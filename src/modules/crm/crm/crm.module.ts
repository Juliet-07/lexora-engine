import { Module } from '@nestjs/common';
import { Bill, BillSchema } from '../finance/schemas/purchases.schema';
import { MongooseModule } from '@nestjs/mongoose';
import {
  Lead,
  LeadSchema,
  ClientPipelineRecord,
  ClientPipelineSchema,
  ContactSchema,
  Contact,
  SlaProfile,
  SlaProfileSchema,
  ClientCommercial,
  ClientCommercialSchema,
  Vendor,
  VendorSchema,
} from './schemas';
import {
  LeadService,
  ClientPipelineService,
  ContactService,
  SlaProfileService,
  ClientCommercialService,
  VendorService,
} from './services';
import {
  LeadController,
  ClientPipelineController,
  ContactController,
  SlaProfileController,
  ClientCommercialController,
  VendorController,
  EmployeeVendorController,
  EmployeeLeadController,
} from './controllers';
import { User, UserSchema } from 'src/modules/auth/schemas/user.schema';
import { EmailService } from 'src/common/utils/mailing/email.service';
import {
  ClientProfileRecord,
  ClientProfileSchema,
} from 'src/modules/tenant/schemas/client-profile.schema';
import { TenantModule } from 'src/modules/tenant/tenant.module';
import {
  Employee,
  EmployeeSchema,
} from 'src/modules/hr/schemas/employee.schema';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Lead.name, schema: LeadSchema },
      { name: ClientPipelineRecord.name, schema: ClientPipelineSchema },
      { name: User.name, schema: UserSchema },
      { name: ClientProfileRecord.name, schema: ClientProfileSchema },
      { name: Contact.name, schema: ContactSchema },
      { name: ClientCommercial.name, schema: ClientCommercialSchema },
      { name: SlaProfile.name, schema: SlaProfileSchema },
      { name: Vendor.name, schema: VendorSchema },
      { name: Employee.name, schema: EmployeeSchema },
      // Read-only here: the vendor Spend tab is derived from the
      // tenant's real paid bills (see VendorService#withFinanceSpend).
      { name: Bill.name, schema: BillSchema },
    ]),
    TenantModule,
  ],
  providers: [
    LeadService,
    ClientPipelineService,
    ContactService,
    SlaProfileService,
    ClientCommercialService,
    VendorService,
    EmailService,
  ],
  controllers: [
    LeadController,
    ClientPipelineController,
    ContactController,
    SlaProfileController,
    ClientCommercialController,
    VendorController,
    EmployeeVendorController,
    EmployeeLeadController,
  ],
  exports: [
    LeadService,
    ClientPipelineService,
    ContactService,
    SlaProfileService,
    ClientCommercialService,
    VendorService,
  ],
})
export class CrmRelationsModule {}
