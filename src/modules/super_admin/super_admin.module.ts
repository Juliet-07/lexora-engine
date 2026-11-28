import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import {
  DemoRequestAdminController,
  DemoRequestPublicController,
  InsightAdminController,
  InsightPublicController,
  KnowledgeBaseAdminController,
  KnowledgeBaseController,
  MediaUploadController,
  NewsletterCampaignAdminController,
  NewsletterSubscriberPublicController,
  PlatformEventAdminController,
  PlatformEventPublicController,
  PolicyTemplateAdminController,
  PolicyTemplateController,
  SuperAdminController,
} from './controllers';
import {
  SuperAdminService,
  SubscriptionExpiryService,
  AvailabilityService,
  DemoRequestService,
  InsightService,
  KnowledgeBaseService,
  NewsletterCampaignService,
  NewsletterCampaignSchedulerService,
  NewsletterSubscriberService,
  PlatformEventService,
  PolicyTemplateService,
} from './services';
import {
  PlatformModule,
  PlatformModuleSchema,
  SubscriptionPlanConfig,
  SubscriptionPlanConfigSchema,
  TenantSubscription,
  TenantSubscriptionSchema,
  RiskRules,
  RiskRulesSchema,
  PlatformContractTemplate,
  PlatformContractTemplateSchema,
  PlatformTemplateFolder,
  PlatformTemplateFolderSchema,
  SuperAdminAvailability,
  SuperAdminAvailabilitySchema,
  DemoRequest,
  DemoRequestSchema,
  Insight,
  InsightSchema,
  KnowledgeEntry,
  KnowledgeEntrySchema,
  NewsletterCampaign,
  NewsletterCampaignSchema,
  NewsletterSubscriber,
  NewsletterSubscriberSchema,
  PlatformEvent,
  PlatformEventSchema,
  PlatformEventRegistration,
  PlatformEventRegistrationSchema,
  PolicyTemplate,
  PolicyTemplateSchema,
} from './schemas';
import { User, UserSchema } from '../auth/schemas/user.schema';
import {
  PaymentTransaction,
  PaymentTransactionSchema,
} from '../payment/payment.schema';
import { EmailModule } from 'src/common/utils/mailing/email.module';
import {
  Employee,
  EmployeeSchema,
  PayrollPolicy,
  PayrollPolicySchema,
} from '../hr/schemas';
import {
  PlatformContractTemplateController,
  PlatformTemplateFolderController,
} from './controllers/contract-template.controller';
import {
  PlatformContractTemplateService,
  PlatformTemplateFolderService,
} from './services/contract-template.service';
import { PaymentModule } from '../payment/payment.module';
import { ReactivationController } from './controllers/reactivation.controller';
import { AdminUserController } from './controllers/admin-user.controller';
import { AdminUserService } from './services/admin-user.service';

@Module({
  imports: [
    EmailModule,
    PaymentModule,
    MongooseModule.forFeature([
      { name: User.name, schema: UserSchema },
      { name: PlatformModule.name, schema: PlatformModuleSchema },
      {
        name: SubscriptionPlanConfig.name,
        schema: SubscriptionPlanConfigSchema,
      },
      { name: TenantSubscription.name, schema: TenantSubscriptionSchema },
      { name: RiskRules.name, schema: RiskRulesSchema },
      { name: Employee.name, schema: EmployeeSchema },
      { name: PayrollPolicy.name, schema: PayrollPolicySchema },
      {
        name: PlatformContractTemplate.name,
        schema: PlatformContractTemplateSchema,
      },
      {
        name: PlatformTemplateFolder.name,
        schema: PlatformTemplateFolderSchema,
      },
      { name: PaymentTransaction.name, schema: PaymentTransactionSchema },
      {
        name: SuperAdminAvailability.name,
        schema: SuperAdminAvailabilitySchema,
      },
      { name: DemoRequest.name, schema: DemoRequestSchema },
      { name: Insight.name, schema: InsightSchema },
      { name: KnowledgeEntry.name, schema: KnowledgeEntrySchema },
      {
        name: NewsletterCampaign.name,
        schema: NewsletterCampaignSchema,
      },
      {
        name: NewsletterSubscriber.name,
        schema: NewsletterSubscriberSchema,
      },
      { name: PolicyTemplate.name, schema: PolicyTemplateSchema },
      { name: PlatformEvent.name, schema: PlatformEventSchema },
      {
        name: PlatformEventRegistration.name,
        schema: PlatformEventRegistrationSchema,
      },
    ]),
  ],
  controllers: [
    SuperAdminController,
    AdminUserController,
    PlatformContractTemplateController,
    PlatformTemplateFolderController,
    InsightAdminController,
    InsightPublicController,
    KnowledgeBaseAdminController,
    KnowledgeBaseController,
    MediaUploadController,
    NewsletterCampaignAdminController,
    NewsletterSubscriberPublicController,
    PolicyTemplateAdminController,
    PolicyTemplateController,
    ReactivationController,
    DemoRequestAdminController,
    DemoRequestPublicController,
    PlatformEventAdminController,
    PlatformEventPublicController,
  ],
  providers: [
    SuperAdminService,
    AdminUserService,
    SubscriptionExpiryService,
    PlatformContractTemplateService,
    PlatformTemplateFolderService,
    AvailabilityService,
    DemoRequestService,
    InsightService,
    KnowledgeBaseService,
    NewsletterCampaignService,
    NewsletterCampaignSchedulerService,
    NewsletterSubscriberService,
    PlatformEventService,
    PolicyTemplateService,
  ],
  exports: [
    SuperAdminService,
    PlatformContractTemplateService,
    PlatformTemplateFolderService,
    MongooseModule,
  ],
})
export class SuperAdminModule {}
