import { Module } from '@nestjs/common';
import { PaymentGatewaysController } from './payment-gateways.controller';

@Module({ controllers: [PaymentGatewaysController] })
export class PaymentsModule {}
