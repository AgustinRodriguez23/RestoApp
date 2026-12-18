import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * El cobro de la cuenta de una mesa (tabla aparte de `payments`: ver TabPayment). Generada con `migration:generate`
 * y retocada como la inicial: el enum sin "public" para que respete el search_path.
 */
export class TabPayments1797560585321 implements MigrationInterface {
  name = 'TabPayments1797560585321';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TYPE "tab_payments_status_enum" AS ENUM('PENDING', 'PROCESSING', 'SUCCEEDED', 'CANCELLED', 'REFUNDED')`);
    await queryRunner.query(
      `CREATE TABLE "tab_payments" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tab_id" uuid NOT NULL, "pay_token" character varying(64) NOT NULL, "restaurant_id" character varying(24) NOT NULL, "table_number" integer NOT NULL, "amount_cents" integer NOT NULL, "currency" character varying(3) NOT NULL, "status" "tab_payments_status_enum" NOT NULL DEFAULT 'PENDING', "attempts" integer NOT NULL DEFAULT '0', "provider" character varying(30), "provider_charge_id" character varying, "provider_refund_id" character varying, "failure_reason" character varying(200), "cancel_requested_at" TIMESTAMP WITH TIME ZONE, "paid_at" TIMESTAMP WITH TIME ZONE, "cancelled_at" TIMESTAMP WITH TIME ZONE, "refunded_at" TIMESTAMP WITH TIME ZONE, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_755dc9a4b9bf82ace12e854d581" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_01b74aa4c8ea4118849eabe45b" ON "tab_payments" ("tab_id")`);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_9f5963570d219582bbd7ad579f" ON "tab_payments" ("pay_token")`);
    await queryRunner.query(`CREATE INDEX "IDX_6778f8c02f05481e0eb68497da" ON "tab_payments" ("provider_charge_id")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "tab_payments"`);
    await queryRunner.query(`DROP TYPE "tab_payments_status_enum"`);
  }
}
