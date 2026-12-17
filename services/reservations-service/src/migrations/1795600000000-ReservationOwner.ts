import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Guarda en cada reserva el id del dueño del restaurante (copia, como el nombre del restaurante), para mandarlo en
 * los eventos: así notifications-service le avisa al dueño sin consultar a restaurants-service.
 * Las reservas que ya existían quedan con null: no generan avisos para el dueño.
 * Con IF NOT EXISTS: en una base de antes de las migraciones (la creaba synchronize con las entidades actuales) la
 * columna ya puede estar.
 */
export class ReservationOwner1795600000000 implements MigrationInterface {
  name = 'ReservationOwner1795600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "reservations" ADD COLUMN IF NOT EXISTS "owner_id" character varying`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "reservations" DROP COLUMN IF EXISTS "owner_id"`);
  }
}
