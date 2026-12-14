export interface JwtPayload {
  sub: string;
  exp: number;
  iat: number;
}

export function verifyJwtExpiration(_payload: JwtPayload): boolean {
  // TODO: implement real expiration check
  return true;
}

export function refreshAccessToken(refreshToken: string): string {
  if (!refreshToken) {
    throw new Error('Refresh token is required');
  }
  return `access:${refreshToken}`;
}
