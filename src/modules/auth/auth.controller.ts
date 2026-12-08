import {
  BadRequestException,
  Controller,
  Delete,
  Post,
  Get,
  Body,
  Req,
  Patch,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { existsSync, mkdirSync } from 'fs';
import { extname, join } from 'path';
import { v4 as uuidv4 } from 'uuid';
import { MAX_PICTURE_BYTES } from 'src/common/upload/upload-limits';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiResponse,
} from '@nestjs/swagger';
import { AuthService } from './services/auth.service';
import {
  RegisterDto,
  LoginDto,
  ChangePasswordDto,
  UpdateProfileDto,
  ForgotPasswordDto,
  ResetPasswordDto,
} from './dto/auth.dto';
import { Public, CurrentUser } from '../../common/decorators/index';
import { Request } from 'express';

import { uploadsPath } from '../../common/upload/storage-paths';
const AVATAR_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

const avatarStorage = diskStorage({
  destination: (_req, _file, cb) => {
    const dir = uploadsPath('avatars');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (_req, file, cb) =>
    cb(null, `${uuidv4()}${extname(file.originalname).toLowerCase()}`),
});

@ApiTags('Auth')
@Controller('auth')
@ApiBearerAuth('bearerAuth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('register')
  @Public()
  @ApiOperation({ summary: 'Register a new user' })
  @ApiResponse({ status: 201, description: 'User registered successfully' })
  async register(@Body() dto: RegisterDto) {
    return this.authService.register(dto);
  }

  @Post('login')
  @Public()
  @ApiOperation({ summary: 'Login with email and password' })
  @ApiResponse({
    status: 200,
    description: 'Login successful, returns JWT tokens',
  })
  async login(@Body() dto: LoginDto, @Req() req: Request) {
    return this.authService.login(dto);
  }

  @Post('forgot-password')
  @Public()
  @ApiOperation({
    summary: 'Request a password reset email',
    description:
      'Always returns a generic success message regardless of whether the email is registered.',
  })
  async forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.authService.forgotPassword(dto);
  }

  @Post('reset-password')
  @Public()
  @ApiOperation({
    summary: 'Reset password using a token from the reset email',
  })
  async resetPassword(@Body() dto: ResetPasswordDto) {
    return this.authService.resetPassword(dto);
  }

  @Get('me')
  @ApiOperation({ summary: 'Get current user profile' })
  async getProfile(@CurrentUser('sub') userId: string) {
    return this.authService.getProfile(userId);
  }

  @Patch('profile')
  @ApiOperation({
    summary: 'Update profile details',
    description:
      'Update firstName, lastName, or phone. Works for all user types.',
  })
  updateProfile(
    @CurrentUser('sub') userId: string,
    @Body() dto: UpdateProfileDto,
  ) {
    return this.authService.updateProfile(userId, dto);
  }

  @Post('profile/avatar')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: avatarStorage,
      limits: { fileSize: MAX_PICTURE_BYTES },
      fileFilter: (_req, file, cb) =>
        AVATAR_TYPES.includes(file.mimetype)
          ? cb(null, true)
          : cb(
              new BadRequestException(
                'Please choose a JPG, PNG, WEBP or GIF picture.',
              ),
              false,
            ),
    }),
  )
  @ApiOperation({
    summary: 'Upload or replace my profile picture',
    description: 'Works for every user type (tenant, staff and employees).',
  })
  uploadAvatar(
    @CurrentUser('sub') userId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.authService.setAvatar(userId, file);
  }

  @Delete('profile/avatar')
  @ApiOperation({ summary: 'Remove my profile picture' })
  removeAvatar(@CurrentUser('sub') userId: string) {
    return this.authService.removeAvatar(userId);
  }

  @Patch('change-password')
  @ApiOperation({ summary: 'Change current user password' })
  async changePassword(
    @CurrentUser('sub') userId: string,
    @Body() dto: ChangePasswordDto,
  ) {
    return this.authService.changePassword(userId, dto);
  }
}
