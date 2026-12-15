import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Market Brief (2026-12-14, Nick's "simplify analytics" ask): one stored brief
 * per Pacific day — the plain-English takeaway and per-market cards at the top
 * of the analytics Market tab, and the daily admin email (`emailedAt` keeps it
 * to one send a day).
 */
export class AddMarketBriefs20261214130000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "market_briefs" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "createdAt" TIMESTAMP NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMP NOT NULL DEFAULT now(),
        "briefDate" date NOT NULL,
        "asOf" TIMESTAMP WITH TIME ZONE NULL,
        "source" varchar(16) NOT NULL,
        "payload" jsonb NOT NULL,
        "emailedAt" TIMESTAMP WITH TIME ZONE NULL,
        CONSTRAINT "PK_market_briefs_id" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_market_briefs_date" UNIQUE ("briefDate")
      )`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "market_briefs"`);
  }
}
