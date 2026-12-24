import { Module } from '@nestjs/common';
import { SecurityModule } from '../security/security.module';
import { OwnerTabsController } from './owner-tabs.controller';
import { PublicTabsController } from './public-tabs.controller';

@Module({ imports: [SecurityModule], controllers: [OwnerTabsController, PublicTabsController] })
export class TabsModule {}
