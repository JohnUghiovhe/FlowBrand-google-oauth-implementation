import { Body, Controller, HttpStatus, Post, Req, Get, UseGuards, Res } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { skipAuth } from '@shared/helpers/skipAuth';
import AuthenticationService from './auth.service';
import { GoogleOAuthProfile, OAuthLoginResponse } from './dto/google-oauth.dto';
import authConfig from '@config/auth.config';
import { CustomHttpException } from '@shared/helpers/custom-http-filter';

@ApiTags('Authentication')
@Controller('auth')
export default class RegistrationController {
  constructor(private readonly authService: AuthenticationService) {}

  @skipAuth()
  @Post('token')
  @ApiOperation({
    summary: 'Swagger OAuth token exchange proxy',
    description:
      'Exchanges Google authorization code for local FlowBrand JWT tokens so Swagger Authorize works end-to-end.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        code: { type: 'string' },
        redirect_uri: { type: 'string' },
        grant_type: { type: 'string', example: 'authorization_code' },
      },
      required: ['code'],
    },
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Returns local bearer token payload for Swagger UI',
  })
  async exchangeSwaggerToken(
    @Body() body: Record<string, string | undefined>,
  ): Promise<Record<string, unknown>> {
    const google = authConfig().google;
    const code = body?.code;

    if (!code) {
      return {
        error: 'invalid_request',
        error_description: 'Missing authorization code',
      };
    }

    if (!google.clientID || !google.clientSecret) {
      return {
        error: 'server_error',
        error_description: 'Google OAuth credentials are not configured on the server',
      };
    }

    const redirectUri = body?.redirect_uri || 'http://localhost:3010/api/docs/oauth2-redirect.html';
    const codeVerifier = body?.code_verifier;

    try {
      const tokenParams = new URLSearchParams({
        code,
        client_id: google.clientID,
        client_secret: google.clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      });

      if (codeVerifier) {
        tokenParams.set('code_verifier', codeVerifier);
      }

      const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: tokenParams,
      });

      const tokenData = (await tokenResponse.json()) as {
        access_token?: string;
        error?: string;
        error_description?: string;
      };

      if (!tokenResponse.ok || !tokenData.access_token) {
        return {
          error: tokenData.error || 'token_exchange_failed',
          error_description: tokenData.error_description || 'Unable to exchange authorization code',
        };
      }

      const profileResponse = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: {
          Authorization: `Bearer ${tokenData.access_token}`,
        },
      });

      const profileData = (await profileResponse.json()) as {
        sub?: string;
        email?: string;
        name?: string;
        picture?: string;
      };

      if (!profileResponse.ok || !profileData.email || !profileData.sub) {
        return {
          error: 'userinfo_fetch_failed',
          error_description: 'Could not fetch profile from Google',
        };
      }

      const oauthPayload: GoogleOAuthProfile = {
        email: profileData.email,
        full_name: profileData.name || profileData.email,
        provider: 'google',
        providerId: profileData.sub,
        avatar_url: profileData.picture || '',
      };

      const result = await this.authService.handleOAuthLogin(oauthPayload);

      return {
        access_token: result.access_token,
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: result.refresh_token,
      };
    } catch (error) {
      return {
        error: 'server_error',
        error_description: error instanceof Error ? error.message : 'Unexpected token exchange error',
      };
    }
  }

  @skipAuth()
  @Get('google')
  @UseGuards(AuthGuard('google'))
  @ApiOperation({
    summary: 'Initiate Google OAuth login',
    description:
      'Redirects user to Google consent screen. User grants permission, then Google redirects to callback endpoint. This is the entry point for OAuth login.',
  })
  @ApiResponse({
    status: 302,
    description: 'Redirects to Google consent screen (googleapis.com)',
  })
  async googleAuth(): Promise<void> {
    // Passport handles the redirect to Google
  }

  @skipAuth()
  @Get('google/callback')
  @UseGuards(AuthGuard('google'))
  @ApiOperation({
    summary: 'Google OAuth callback handler',
    description:
      'Callback endpoint that Google redirects to after user authentication. Validates auth code, creates/links user, issues JWT access token and refresh token, sets secure cookie, and redirects to dashboard.',
  })
  @ApiResponse({
    status: 302,
    description: 'Redirects to frontend dashboard on success with access_token cookie set',
  })
  @ApiResponse({
    status: 302,
    description: 'Redirects to login error page on failure',
  })
  @ApiResponse({
    status: HttpStatus.INTERNAL_SERVER_ERROR,
    description: 'OAuth login failed',
  })
  async googleAuthRedirect(
    @Req() req: Request & { user?: GoogleOAuthProfile },
    @Res() res: Response,
  ): Promise<void> {
    const payload = req.user;

    if (!payload) {
      const frontend = (authConfig().frontendUrl || '').replace(/\/$/, '');
      const target = frontend ? `${frontend}/login?error=oauth_failed` : '/login?error=oauth_failed';
      res.redirect(HttpStatus.FOUND, target);
      return;
    }

    try {
      const result: OAuthLoginResponse = await this.authService.handleOAuthLogin(payload);
      res.cookie('access_token', result.access_token, {
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
      });

      const frontend = authConfig().frontendUrl || '';
      const target = frontend ? `${frontend.replace(/\/$/, '')}/dashboard` : '/dashboard';
      res.redirect(HttpStatus.FOUND, target);
    } catch (err: unknown) {
      const frontend = authConfig().frontendUrl || '';
      const isCustom = err instanceof CustomHttpException;
      const safeMessage = isCustom && err instanceof Error ? err.message : 'OAuth login failed';

      const errorParam = isCustom ? encodeURIComponent(String(safeMessage)) : 'oauth_failed';
      const errorTarget = frontend
        ? `${frontend.replace(/\/$/, '')}/login?error=${errorParam}`
        : `/login?error=${errorParam}`;

      if (!isCustom) {
        console.error('OAuth login error:', err);
      }

      res.status(HttpStatus.FOUND).redirect(errorTarget);
    }
  }
}
