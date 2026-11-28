import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Public, UserTypes } from 'src/common/decorators';
import { UserType } from 'src/common/interfaces/user-role.enum';
import { PlatformEventService } from '../services/platform-event.service';
import {
  SetRegistrationStatusDto,
  SubmitEventRegistrationDto,
  UpsertPlatformEventDto,
} from '../dtos/platform-event.dto';

// The website's Events page — unauthenticated by design.
@ApiTags('Public — Events')
@Public()
@Controller('public/events')
export class PlatformEventPublicController {
  constructor(private readonly service: PlatformEventService) {}

  @Get()
  getAll() {
    return this.service.getPublic();
  }

  @Post('register')
  register(@Body() dto: SubmitEventRegistrationDto) {
    return this.service.register(dto);
  }
}

@ApiTags('SuperAdmin — Events')
@ApiBearerAuth()
@UserTypes(UserType.SUPER_ADMIN)
@Controller('super-admin/events')
export class PlatformEventAdminController {
  constructor(private readonly service: PlatformEventService) {}

  @Get()
  getAll() {
    return this.service.getAllForAdmin();
  }

  @Post()
  create(@Body() dto: UpsertPlatformEventDto) {
    return this.service.create(dto);
  }

  @Get(':id/registrations')
  registrations(@Param('id') id: string) {
    return this.service.registrations(id);
  }

  @Patch('registrations/:regId/status')
  setRegistrationStatus(
    @Param('regId') regId: string,
    @Body() dto: SetRegistrationStatusDto,
  ) {
    return this.service.setRegistrationStatus(regId, dto.status);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpsertPlatformEventDto) {
    return this.service.update(id, dto);
  }

  @Delete(':id')
  delete(@Param('id') id: string) {
    return this.service.delete(id);
  }
}
