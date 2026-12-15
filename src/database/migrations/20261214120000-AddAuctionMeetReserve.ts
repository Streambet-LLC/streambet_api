import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * "Pay the reserve" (2026-12-14): a bidder whose max covers the reserve can
 * tick a box so their bid goes straight up to the reserve, and the lot sells
 * to them even if nobody else bids it up.
 *
 * - `auction_bids.meet_reserve`: the choice on each bid, for the audit trail.
 * - `auctions.proxy_meets_reserve`: the current leader's choice, kept next
 *   to `proxy_max_usd` so the engine can apply it when the leader's proxy
 *   counters a challenger.
 */
export class AddAuctionMeetReserve20261214120000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "auction_bids" ADD COLUMN IF NOT EXISTS "meet_reserve" boolean NOT NULL DEFAULT false`,
    );
    await queryRunner.query(
      `ALTER TABLE "auctions" ADD COLUMN IF NOT EXISTS "proxy_meets_reserve" boolean NOT NULL DEFAULT false`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "auctions" DROP COLUMN IF EXISTS "proxy_meets_reserve"`,
    );
    await queryRunner.query(
      `ALTER TABLE "auction_bids" DROP COLUMN IF EXISTS "meet_reserve"`,
    );
  }
}
