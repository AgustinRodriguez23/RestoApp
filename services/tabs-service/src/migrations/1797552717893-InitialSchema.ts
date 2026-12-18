import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Esquema inicial, generado con `migration:generate` sobre una base vacía y retocado a mano:
 * - Los enums y los índices van sin "public": así respetan el search_path y caen en el schema del servicio
 *   (los tests usan uno temporal).
 * - La extensión la crea esta migración (installExtensions está apagado en database.config).
 * - Los dos índices únicos parciales son las reglas de la cuenta: una sola activa por mesa y una sola por reserva.
 */
export class InitialSchema1797552717893 implements MigrationInterface {
  name = 'InitialSchema1797552717893';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // uuid_generate_v4() para los ids
    await queryRunner.query(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA public`);

    await queryRunner.query(
      `CREATE TABLE "outbox_messages" ("id" uuid NOT NULL, "type" character varying(100) NOT NULL, "payload" jsonb NOT NULL, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "published_at" TIMESTAMP WITH TIME ZONE, "attempts" integer NOT NULL DEFAULT '0', "next_attempt_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "last_error" text, CONSTRAINT "PK_0171348f527c64b137e4d4f5b66" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_2e592fb4c609b30f2927501846" ON "outbox_messages" ("published_at", "next_attempt_at")`,
    );
    await queryRunner.query(
      `CREATE TABLE "processed_messages" ("consumer" character varying(100) NOT NULL, "message_id" uuid NOT NULL, "processed_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_d4853eee97acfc588e49f9290d1" PRIMARY KEY ("consumer", "message_id"))`,
    );
    await queryRunner.query(`CREATE TYPE "tabs_status_enum" AS ENUM('OPEN', 'CLOSED', 'PAID', 'CANCELLED')`);
    await queryRunner.query(
      `CREATE TABLE "tabs" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "restaurant_id" character varying(24) NOT NULL, "restaurant_name" character varying(100) NOT NULL, "owner_id" character varying NOT NULL, "table_number" integer NOT NULL, "reservation_id" uuid, "customer_name" character varying(100), "deposit_cents" integer NOT NULL DEFAULT '0', "currency" character varying(3) NOT NULL, "status" "tabs_status_enum" NOT NULL DEFAULT 'OPEN', "total_cents" integer, "amount_due_cents" integer, "pay_token" character varying(64), "opened_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "closed_at" TIMESTAMP WITH TIME ZONE, "paid_at" TIMESTAMP WITH TIME ZONE, "cancelled_at" TIMESTAMP WITH TIME ZONE, "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "UQ_48da5695a7aa063d1a4cd5eb837" UNIQUE ("pay_token"), CONSTRAINT "PK_3941e8f644528bfc73a3a16afe4" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_76f9f19458eae615a8fb3d47ef" ON "tabs" ("restaurant_id", "opened_at")`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "tabs_one_per_reservation" ON "tabs" ("reservation_id") WHERE "status" <> 'CANCELLED' AND "reservation_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "tabs_one_active_per_table" ON "tabs" ("restaurant_id", "table_number") WHERE "status" IN ('OPEN', 'CLOSED')`,
    );
    await queryRunner.query(
      `CREATE TABLE "tab_items" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tab_id" uuid NOT NULL, "menu_item_id" character varying(24) NOT NULL, "name" character varying(100) NOT NULL, "variant_name" character varying(60), "unit_price_cents" integer NOT NULL, "quantity" integer NOT NULL, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_d1fd0b3fcfc8422048100b2fa41" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_b27eb89de8478cc24ca99ad37b" ON "tab_items" ("tab_id")`);
    await queryRunner.query(
      `ALTER TABLE "tab_items" ADD CONSTRAINT "FK_b27eb89de8478cc24ca99ad37bd" FOREIGN KEY ("tab_id") REFERENCES "tabs"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "tab_items" DROP CONSTRAINT "FK_b27eb89de8478cc24ca99ad37bd"`);
    await queryRunner.query(`DROP INDEX "IDX_b27eb89de8478cc24ca99ad37b"`);
    await queryRunner.query(`DROP TABLE "tab_items"`);
    await queryRunner.query(`DROP INDEX "tabs_one_active_per_table"`);
    await queryRunner.query(`DROP INDEX "tabs_one_per_reservation"`);
    await queryRunner.query(`DROP INDEX "IDX_76f9f19458eae615a8fb3d47ef"`);
    await queryRunner.query(`DROP TABLE "tabs"`);
    await queryRunner.query(`DROP TYPE "tabs_status_enum"`);
    await queryRunner.query(`DROP TABLE "processed_messages"`);
    await queryRunner.query(`DROP INDEX "IDX_2e592fb4c609b30f2927501846"`);
    await queryRunner.query(`DROP TABLE "outbox_messages"`);
    // La extensión no se borra: es de la base, y puede usarla otro schema
  }
}
