import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

// Corpo de POST /auth/refresh e POST /auth/logout.
export class RefreshTokenDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  refreshToken: string;
}
