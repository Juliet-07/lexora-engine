import {
  Injectable,
  ConflictException,
  UnauthorizedException,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcryptjs';
import * as crypto from 'crypto';
import { unlink } from 'fs/promises';
import { basename, join } from 'path';
import { User, UserDocument, Session, SessionDocument } from '../schemas';
import {
  RegisterDto,
  LoginDto,
  ChangePasswordDto,
  UpdateProfileDto,
  ForgotPasswordDto,
  ResetPasswordDto,
} from '../dto/auth.dto';
import { JwtPayload } from '../strategies/jwt.strategy';
import {
  AccountStatus,
  PlatformModuleKey,
  STAFF_ROLE_MODULE_ACCESS,
  SuperAdminRole,
  UserType,
} from 'src/common/interfaces/user-role.enum';
import {
  ClientProfileDocument,
  ClientProfileRecord,
} from '../../tenant/schemas/client-profile.schema';
import { Employee, EmployeeDocument, EmploymentStatus } from '../../hr/schemas';
import { EmailService } from '../../../common/utils/mailing/email.service';

import { uploadsPath } from '../../../common/upload/storage-paths';
@Injectable()
export class AuthService {
  constructor(
    @InjectModel(User.name) private userModel: Model<UserDocument>,
    @InjectModel(Session.name) private sessionModel: Model<SessionDocument>,
    @InjectModel(ClientProfileRecord.name)
    private clientProfileModel: Model<ClientProfileDocument>,
    @InjectModel(Employee.name)
    private readonly employeeModel: Model<EmployeeDocument>,
    private jwtService: JwtService,
    private configService: ConfigService,
    private readonly mailService: EmailService,
  ) {}

  async register(dto: RegisterDto) {
    const existing = await this.userModel.findOne({
      userType: UserType.SUPER_ADMIN,
    });
    if (existing)
      throw new ForbiddenException(
        'Super admin already exists. Contact your system administrator',
      );

    const emailTaken = await this.userModel.findOne({ email: dto.email });
    if (emailTaken) throw new ConflictException('Email already in use');

    const hashed = await bcrypt.hash(dto.password, 12);
    const user = await this.userModel.create({
      userType: UserType.SUPER_ADMIN,
      firstName: dto.firstName,
      lastName: dto.lastName,
      email: dto.email,
      password: hashed,
      adminRole: SuperAdminRole.SUPER_ADMIN,
      status: AccountStatus.ACTIVE,
      isEmailVerified: true,
    });

    return { user: this.sanitize(user) };
  }

  async login(dto: LoginDto) {
    const user = await this.userModel
      .findOne({ email: dto.email.toLowerCase() })
      .select('+password');

    if (!user) throw new UnauthorizedException('Invalid credentials');

    let linkedEmployee: EmployeeDocument | null = null;
    if (user.userType === UserType.EMPLOYEE) {
      linkedEmployee = await this.employeeModel.findOne({ userId: user._id });
    }

    if (
      user.status === AccountStatus.SUSPENDED &&
      linkedEmployee?.employmentStatus === EmploymentStatus.SUSPENDED &&
      linkedEmployee.suspensionEndDate &&
      linkedEmployee.suspensionEndDate <= new Date()
    ) {
      linkedEmployee.employmentStatus = EmploymentStatus.ACTIVE;
      linkedEmployee.suspensionReason = null;
      linkedEmployee.suspensionStartDate = null;
      linkedEmployee.suspensionEndDate = null;
      await linkedEmployee.save();

      user.status = AccountStatus.ACTIVE;
      await user.save();
    }

    if (user.status === AccountStatus.SUSPENDED) {
      throw new UnauthorizedException(
        'Account has been suspended. Contact support',
      );
    }

    if (user.status === AccountStatus.INACTIVE) {
      throw new UnauthorizedException(
        'Account is inactive. Contact your administrator',
      );
    }

    // Real, separate check from account status above — an ex-client
    // relationship has genuinely ended, so their portal access is
    // revoked even though their account status itself is untouched
    // and all their records remain retained elsewhere in the system.
    if (user.userType === UserType.CLIENT) {
      const profile = await this.clientProfileModel
        .findOne({ userId: user._id })
        .select('isExClient')
        .lean();
      if (profile?.isExClient) {
        throw new UnauthorizedException(
          'This account is no longer active. Please contact your advisor.',
        );
      }
    }

    const valid = await bcrypt.compare(dto.password, user.password);
    if (!valid) throw new UnauthorizedException('Invalid credentials');

    // if (user.status === AccountStatus.PENDING) {
    //   user.status = AccountStatus.ACTIVE;
    // }

    const wasPending = user.status === AccountStatus.PENDING;

    const updatedUser = await this.userModel.findByIdAndUpdate(
      user._id,
      {
        lastLoginAt: new Date(),
        ...(wasPending && {
          status: AccountStatus.ACTIVE,
        }),
      },
      { new: true },
    );

    const tokens = await this.generateAccessToken(updatedUser);
    await this.saveSession(updatedUser, tokens.refreshToken);

    // ── Attach KYC context for client users ──────────────────
    let kycContext: {
      kycStatus: string;
      profileCompletionPercent: number;
      hasDraft: boolean;
    } | null = null;

    if (updatedUser.userType === UserType.CLIENT) {
      const profile = await this.clientProfileModel
        .findOne({ userId: updatedUser._id })
        .select('kycStatus profileCompletionPercent metadata')
        .lean();

      const kycStatus = profile?.kycStatus ?? 'not_started';
      const completionPercent = profile?.profileCompletionPercent ?? 0;
      const hasDraft = completionPercent > 0 && kycStatus === 'not_started';

      kycContext = {
        kycStatus,
        profileCompletionPercent: completionPercent,
        hasDraft,
      };
    }

    let hierarchyRole: string | null = null;
    // A Manager who also acts as their team's Head of Department.
    let actsAsHod = false;
    let employeeProfileId: string | null = null;

    if (
      updatedUser.userType === UserType.EMPLOYEE ||
      updatedUser.userType === UserType.TENANT
    ) {
      const employee = await this.employeeModel
        .findOne({ userId: updatedUser._id })
        .select('hierarchyRole actsAsHod')
        .lean();
      hierarchyRole = employee?.hierarchyRole ?? null;
      actsAsHod = !!employee?.actsAsHod;
      employeeProfileId = employee
        ? (employee._id as Types.ObjectId).toString()
        : null;
    }

    // Resolved server-side, once, at login — the frontend never
    // needs its own copy of "which role unlocks which module."
    let accessibleModules: PlatformModuleKey[] = [];
    if (updatedUser.userType === UserType.TENANT) {
      accessibleModules = Object.values(PlatformModuleKey); // full access
    } else if (updatedUser.userType === UserType.EMPLOYEE) {
      const granted = new Set<PlatformModuleKey>();
      for (const role of updatedUser.roles ?? []) {
        const mods =
          STAFF_ROLE_MODULE_ACCESS[
            role as keyof typeof STAFF_ROLE_MODULE_ACCESS
          ];
        mods?.forEach((m) => granted.add(m));
      }
      accessibleModules = Array.from(granted);
    }

    return {
      user: this.sanitize(updatedUser),
      tokens,
      ...(kycContext && { kycContext }),
      ...(hierarchyRole && { hierarchyRole }),
      ...(actsAsHod && { actsAsHod }),
      ...(employeeProfileId && { employeeProfileId }),
      accessibleModules,
    };
  }

  async getProfile(userId: string): Promise<object> {
    const user = await this.userModel
      .findById(userId)
      .populate('tenantId', 'firstName lastName email tenantProfile')
      .populate('createdBy', 'firstName lastName email')
      .lean();

    if (!user) throw new NotFoundException('User not found');

    if (
      (user as any).userType === 'client' ||
      (user as any).userType === 'employee'
    ) {
      const profileQuery =
        (user as any).userType === 'client'
          ? { userId: new Types.ObjectId(userId) }
          : { _id: new Types.ObjectId((user as any).clientId) };

      const clientProfile = await this.clientProfileModel
        .findOne(profileQuery)
        .select('_id classifications kycStatus')
        .lean();

      return {
        ...user,
        clientProfileId: clientProfile?._id?.toString() ?? null,
        clientClassifications: clientProfile?.classifications ?? null,
        clientKycStatus: clientProfile?.kycStatus ?? null,
      };
    }
    return user as UserDocument;
  }

  async updateProfile(userId: string, dto: UpdateProfileDto): Promise<object> {
    const update: any = {};
    if (dto.firstName) update.firstName = dto.firstName;
    if (dto.lastName) update.lastName = dto.lastName;
    if (dto.phone) update.phone = dto.phone;

    if (!Object.keys(update).length) {
      throw new BadRequestException('No fields provided to update');
    }

    const user = await this.userModel
      .findByIdAndUpdate(userId, { $set: update }, { new: true })
      .select('-password -passwordResetToken');

    if (!user) throw new NotFoundException('User not found');
    return user;
  }

  // ── Profile picture ───────────────────────────────────────
  // Stored on the user account (so every user type has one) and mirrored to
  // the employee record, which is what the HR screens read.

  private async deleteAvatarFile(url?: string | null) {
    if (!url || !url.startsWith('/uploads/avatars/')) return;
    try {
      await unlink(uploadsPath('avatars', basename(url)));
    } catch {
      // Already gone — nothing to clean up.
    }
  }

  async setAvatar(
    userId: string,
    file: Express.Multer.File,
  ): Promise<{ avatarUrl: string }> {
    if (!file) throw new BadRequestException('No picture uploaded.');
    const user = await this.userModel.findById(userId).select('avatarUrl');
    if (!user) {
      await this.deleteAvatarFile(`/uploads/avatars/${file.filename}`);
      throw new NotFoundException('User not found');
    }
    const previous = user.avatarUrl;
    const avatarUrl = `/uploads/avatars/${file.filename}`;
    await this.userModel.updateOne({ _id: user._id }, { $set: { avatarUrl } });
    await this.employeeModel.updateOne(
      { userId: user._id },
      { $set: { avatarUrl } },
    );
    await this.deleteAvatarFile(previous);
    return { avatarUrl };
  }

  async removeAvatar(userId: string): Promise<{ avatarUrl: null }> {
    const user = await this.userModel.findById(userId).select('avatarUrl');
    if (!user) throw new NotFoundException('User not found');
    await this.userModel.updateOne(
      { _id: user._id },
      { $set: { avatarUrl: null } },
    );
    await this.employeeModel.updateOne(
      { userId: user._id },
      { $set: { avatarUrl: null } },
    );
    await this.deleteAvatarFile(user.avatarUrl);
    return { avatarUrl: null };
  }

  async changePassword(userId: string, dto: ChangePasswordDto): Promise<void> {
    if (dto.newPassword !== dto.confirmPassword) {
      throw new BadRequestException(
        'New password and confirm password do not match',
      );
    }

    const user = await this.userModel.findById(userId).select('+password');
    if (!user) throw new NotFoundException('User not found');

    const valid = await bcrypt.compare(dto.currentPassword, user.password);
    if (!valid) throw new BadRequestException('Current password is incorrect');

    const isSame = await bcrypt.compare(dto.newPassword, user.password);
    if (isSame) {
      throw new BadRequestException(
        'New password must be different from your current password',
      );
    }

    const hashed = await bcrypt.hash(dto.newPassword, 12);

    await this.userModel.findByIdAndUpdate(user._id, {
      password: hashed,
      mustChangePassword: false,
    });

    await this.sessionModel.updateMany(
      { userId: new Types.ObjectId(userId) },
      { isActive: false },
    );
  }

  // ─────────────────────────────────────────────────────────────
  // FORGOT / RESET PASSWORD
  // ─────────────────────────────────────────────────────────────

  async forgotPassword(
    dto: ForgotPasswordDto,
  ): Promise<{ success: true; message: string }> {
    // Real security practice: the response is identical whether or
    // not the email is registered, so this endpoint can't be used
    // to check who has an account.
    const genericResponse = {
      success: true as const,
      message: 'If that email is registered, a reset link has been sent.',
    };

    const user = await this.userModel.findOne({
      email: dto.email.toLowerCase(),
    });
    if (!user) return genericResponse;

    // Real random token — only its hash is ever stored, so a
    // database leak alone can't be used to reset anyone's password.
    // The raw token only ever exists in the email itself.
    const rawToken = crypto.randomBytes(32).toString('hex');
    const hashedToken = crypto
      .createHash('sha256')
      .update(rawToken)
      .digest('hex');

    await this.userModel.findByIdAndUpdate(user._id, {
      passwordResetToken: hashedToken,
      passwordResetExpires: new Date(Date.now() + 60 * 60 * 1000), // 1 hour
    });

    const baseUrl =
      user.userType === UserType.CLIENT
        ? process.env.CLIENT_APP_URL
        : process.env.TENANT_APP_URL;

    await this.mailService.sendPasswordReset({
      to: user.email,
      firstName: user.firstName,
      resetUrl: `${baseUrl}/reset-password?token=${rawToken}`,
    });

    return genericResponse;
  }

  async resetPassword(dto: ResetPasswordDto): Promise<void> {
    if (dto.newPassword !== dto.confirmPassword) {
      throw new BadRequestException(
        'New password and confirm password do not match',
      );
    }

    const hashedToken = crypto
      .createHash('sha256')
      .update(dto.token)
      .digest('hex');

    const user = await this.userModel.findOne({
      passwordResetToken: hashedToken,
      passwordResetExpires: { $gt: new Date() },
    });
    if (!user) {
      throw new BadRequestException(
        'This reset link is invalid or has expired',
      );
    }

    const hashed = await bcrypt.hash(dto.newPassword, 12);

    await this.userModel.findByIdAndUpdate(user._id, {
      password: hashed,
      passwordResetToken: null,
      passwordResetExpires: null,
      mustChangePassword: false,
    });

    await this.sessionModel.updateMany(
      { userId: user._id },
      { isActive: false },
    );
  }

  // ─────────────────────────────────────────────────────────────
  // PRIVATE HELPERS
  // ─────────────────────────────────────────────────────────────
  private async generateAccessToken(user: UserDocument) {
    const payload: JwtPayload = {
      sub: user._id.toString(),
      email: user.email,
      userType: user.userType,
      roles: user.roles,
      tenantId: user.tenantId?.toString() || null,
    };

    const [accessToken, refreshToken] = await Promise.all([
      this.jwtService.signAsync(payload, {
        secret: this.configService.get('jwt.secret'),
        expiresIn: this.configService.get('jwt.expiresIn'),
      }),
      this.jwtService.signAsync(payload, {
        secret: this.configService.get('jwt.refreshSecret'),
        expiresIn: this.configService.get('jwt.refreshExpiresIn'),
      }),
    ]);

    return { accessToken, refreshToken };
  }

  private async saveSession(
    user: UserDocument,
    refreshToken: string,
    ipAddress?: string,
    userAgent?: string,
  ) {
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 30);

    await this.sessionModel.create({
      userId: user._id,
      userType: user.userType,
      tenantId: user.tenantId || null,
      refreshToken,
      expiresAt,
      ipAddress,
      userAgent,
    });
  }

  private sanitize(user: UserDocument) {
    const obj = user.toObject ? user.toObject() : { ...user };
    delete obj.password;
    delete obj.passwordResetToken;
    return obj;
  }
}
