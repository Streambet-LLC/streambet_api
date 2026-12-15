import { BaseEntity } from '../../common/entities/base.entity';
import { Column, Entity, Unique } from 'typeorm';

/**
 * One stored Market Brief per day (Pacific date): the "today" takeaway and
 * per-market cards on the analytics Market tab, plus the daily admin email.
 * Rebuilt when a newer heat snapshot lands or an admin refreshes it;
 * `emailedAt` makes the daily email send once even with several API tasks.
 */
@Entity('market_briefs')
@Unique('UQ_market_briefs_date', ['briefDate'])
export class MarketBrief extends BaseEntity {
  /** Pacific calendar day the brief is for (YYYY-MM-DD). */
  @Column({ type: 'date' })
  briefDate: string;

  /** Capture time of the newest market snapshot the brief was built from. */
  @Column({ type: 'timestamptz', nullable: true })
  asOf: Date | null;

  /** Who wrote the sentences: 'claude', or 'rules' when Claude wasn't available. */
  @Column({ type: 'varchar', length: 16 })
  source: 'claude' | 'rules';

  /** The full brief (see MarketBriefPayload in market-brief.service). */
  @Column({ type: 'jsonb' })
  payload: Record<string, unknown>;

  @Column({ type: 'timestamptz', nullable: true })
  emailedAt: Date | null;
}
