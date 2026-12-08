import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { User, UserDocument } from '../schemas';
import { SubscriptionAccessService } from '../services/subscription-access.service';
import { AccountStatus } from '../../../common/interfaces/user-role.enum';

export interface JwtPayload {
  sub: string;
  email: string;
  userType: string;
  roles: string[];
  tenantId: string | null;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    configService: ConfigService,

    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    private readonly subscriptionAccess: SubscriptionAccessService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: configService.get<string>('jwt.secret'),
    });
  }

  async validate(payload: JwtPayload): Promise<JwtPayload> {
    const user = await this.userModel
      .findById(payload.sub)
      .select('status userType')
      .lean();

    if (!user) throw new UnauthorizedException('User not found');
    if (user.status !== AccountStatus.ACTIVE) {
      throw new UnauthorizedException('Account is not active');
    }

    // The tenant's trial / subscription must still be running. Checked on
    // every request (not only at login) so a session that is already open is
    // cut off the moment the end date passes. Super admin is exempt.
    await this.subscriptionAccess.assertAccess(
      this.subscriptionAccess.resolveTenantId({
        sub: payload.sub,
        userType: user.userType,
        tenantId: payload.tenantId,
      }),
    );

    // Return the full payload — attached to request.user
    return payload;
  }
}
