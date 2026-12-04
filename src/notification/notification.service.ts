import { Cache, CACHE_MANAGER } from '@nestjs/cache-manager';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UsersService } from 'src/users/users.service';
import { NOTIFICATION_TEMPLATE } from './notification.templates';
import { EmailType } from 'src/enums/email-type.enum';
import { User } from 'src/users/entities/user.entity';
import { QueueService } from 'src/queue/queue.service';
import { CurrencyType, CurrencyTypeText } from 'src/enums/currency.enum';
import { BettingSummaryService } from 'src/redis/betting-summary.service';

@Injectable()
export class NotificationService {
  constructor(
    @Inject(CACHE_MANAGER) private cacheManager: Cache,
    private readonly usersService: UsersService,
    private readonly configService: ConfigService,
    private readonly queueService: QueueService,
    private readonly bettingSummaryService: BettingSummaryService,
  ) {}

  async addNotificationPermision(userId: string) {
    const cacheKey = `user_${userId}_Notification_Settings`;
    const cachedNotificationSettings = await this.cacheManager.get(cacheKey);
    if (cachedNotificationSettings) {
      return cachedNotificationSettings;
    } else {
      const userDetails = await this.usersService.findUserByUserId(userId);
      const settings = userDetails.notificationPreferences;
      if (settings) {
        const expireTime = this.configService.get<number>('email.ttls.fullDay');
        await this.cacheManager.set(cacheKey, settings, expireTime);
      }
      return settings;
    }
  }

  async sendSMTPForWelcome(
    userId: string,
    receiverEmail: string,
    username: string,
  ) {
    try {
      const receiverNotificationPermission =
        await this.addNotificationPermision(userId);
      if (
        receiverNotificationPermission['emailNotification'] &&
        receiverEmail
      ) {
        if (receiverEmail.indexOf('@example.com') !== -1) {
          return true;
        }
        const dashboardLink =
          this.configService.get<string[]>('email.HOST_URL') || '';
        const subject = NOTIFICATION_TEMPLATE.EMAIL_WELCOME.TITLE();
        const emailData = {
          toAddress: [receiverEmail],
          subject,
          params: {
            fullName: username,
            dashboardLink,
            creatorSignUpForm: `${dashboardLink}/seller/shop/manage`,
          },
        };

        await this.queueService.addEmailJob(emailData, EmailType.Welcome);

        return true;
      }
    } catch (e) {
      Logger.error('unable to send email', e);
    }
  }
  async sendSMTPForPasswordReset(
    receiverEmail: string,
    username: string,
    resetLink: string,
  ) {
    try {
      if (receiverEmail) {
        if (receiverEmail.indexOf('@example.com') !== -1) {
          return true;
        }

        const subject = NOTIFICATION_TEMPLATE.EMAIL_PASSWORD_RESET.TITLE();
        const emailData = {
          toAddress: [receiverEmail],
          subject,
          params: {
            fullName: username,
            resetLink,
          },
        };

        await this.queueService.addEmailJob(emailData, EmailType.PasswordReset);

        return true;
      }
    } catch (e) {
      Logger.error('unable to send email', e);
    }
  }

  //As per client feedback, only one email should be sent to winners (bet_won)
  /*
  async sendSMTPForWonFreeCoin(
    userId: string,
    receiverEmail: string,
    username: string,
    streamName: string,
    amount: number,
    roundName: string,
  ) {
    try {
      const receiverNotificationPermission =
        await this.addNotificationPermision(userId);
      if (
        receiverNotificationPermission['emailNotification'] &&
        receiverEmail
      ) {
        if (receiverEmail.indexOf('@example.com') !== -1) {
          return true;
        }

        const subject = NOTIFICATION_TEMPLATE.EMAIL_FREE_COIN_WON.TITLE({
          streamName,
        });
        const blogPostLink = '#';
        const convertedCoin = Number(amount / 100);
        const emailData = {
          toAddress: [receiverEmail],
          subject,
          params: {
            streamName,
            fullName: username,
            amount: amount.toLocaleString('en-US'),
            roundName,
            convertedCoin: convertedCoin.toLocaleString('en-US'),
            blogPostLink,
          },
        };

        await this.queueService.addEmailJob(
          emailData,
          EmailType.BetWonFreeCoin,
        );

        return true;
      }
    } catch (e) {
      Logger.error('unable to send email', e);
    }
  }
    */

  /**
   * Sends a coin purchase success email notification to the user via SMTP.
   * Checks user notification preferences and skips sending to test/demo emails.
   *
   * @param userId - The ID of the user who purchased coins
   * @param goldCoin - The number of gold coins purchased
   * @param sweepCoin - The number of sweep coins purchased
   * @returns Promise<boolean | void> - Returns true if email sent or skipped, void otherwise
   */
  async sendSMTPForCoinPurchaseSuccess(
    userId: string,
    goldCoins: number,
    sweepCoins: number,
  ) {
    try {
      const receiver = await this.usersService.findUserByUserId(userId);
      const receiverEmail = receiver?.email;
      const receiverNotificationPermission =
        await this.addNotificationPermision(userId);
      if (
        receiverNotificationPermission['emailNotification'] &&
        receiverEmail
      ) {
        if (receiverEmail.indexOf('@example.com') !== -1) {
          return true;
        }

        const subject = NOTIFICATION_TEMPLATE.EMAIL_COIN_PURCHASED.TITLE();

        const emailData = {
          toAddress: [receiverEmail],
          subject,
          params: {
            fullName: receiver.username,
            goldCoins: goldCoins,
            sweepCoins: sweepCoins,
          },
        };

        await this.queueService.addEmailJob(emailData, EmailType.CoinPurchase);

        return true;
      }
    } catch (e) {
      Logger.error('Unable to send coin purchase success mail', e);
    }
  }

  async sendSMTPForAccountVerification(
    userId: string,
    redirect: string,
    token: string,
    user: User,
  ) {
    try {
      const receiver = await this.usersService.findUserByUserId(userId);
      const receiverEmail = receiver?.email;
      const receiverNotificationPermission =
        await this.addNotificationPermision(userId);
      if (
        receiverNotificationPermission['emailNotification'] &&
        receiverEmail
      ) {
        if (receiverEmail.indexOf('@example.com') !== -1) {
          return true;
        }
        const hostUrl = this.configService.get<string>('email.HOST_URL');
        const profileLink = this.configService.get<string>(
          'email.APPLICATION_HOST',
        );

        const host = this.configService.get<string>('email.APPLICATION_HOST');
        const verifyLink = redirect
          ? `${hostUrl}/auth/verify-email?token=${token}&redirect=${redirect}`
          : `${hostUrl}/auth/verify-email?token=${token}`;

        const emailData = {
          subject: 'Verify your collectIQ email',
          toAddress: [user.email],
          params: {
            host,
            profileLink,
            title: 'Activation Email',
            verifyLink,
            code: '',
            fullName: user.name || user.username,
          },
        };

        await this.queueService.addEmailJob(
          emailData,
          EmailType.AccountVerification,
        );
        return true;
      }
    } catch (e) {
      Logger.error('Unable to send coin purchase success mail', e);
    }
  }

  /**
   * Sends betting summary emails to all participants when a stream ends.
   * Aggregates all bet results from Redis and sends a single summary email per user.
   * Cleans up participant tracking after all email attempts complete.
   *
   * @param streamId - The ID of the stream that ended
   * @param userIds - Array of user IDs who participated in betting on this stream
   * @returns Promise<void> - Resolves when all emails have been attempted and cleanup is complete
   */
  async sendStreamBettingSummaryEmails(
    streamId: string,
    userIds: string[],
  ): Promise<void> {
    await Promise.allSettled(
      userIds.map((userId) => this.sendUserBettingSummary(streamId, userId)),
    );
    await this.bettingSummaryService.clearStreamParticipants(streamId);
  }

  /**
   * Sends a betting summary email for a single user.
   * Retrieves aggregated bet results from Redis and queues the summary email.
   * Only deletes Redis data after successful email queuing to preserve data for retry on failure.
   * Checks user notification preferences and skips sending to test/demo emails.
   *
   * @param streamId - The ID of the stream
   * @param userId - The user ID to send summary to
   * @returns Promise<void> - Resolves when email is queued or skipped
   * @throws Error if email queuing fails (preserves Redis data for retry)
   */
  private async sendUserBettingSummary(
    streamId: string,
    userId: string,
  ): Promise<void> {
    let summary;
    let receiver;
    let receiverNotificationPermission;

    try {
      summary = await this.bettingSummaryService.getBettingSummary(
        streamId,
        userId,
      );
      if (!summary) return;

      receiver = await this.usersService.findUserByUserId(userId);
      if (!receiver?.email || receiver.email.includes('@example.com')) return;

      receiverNotificationPermission =
        await this.addNotificationPermision(userId);
      if (!receiverNotificationPermission?.['emailNotification']) return;
    } catch (error) {
      Logger.error(
        `Failed to fetch data for Pick summary email - streamId: ${streamId}, userId: ${userId}`,
        error,
      );
      throw error;
    }

    const dashboardLink =
      this.configService.get<string>('email.HOST_URL') || '';
    const subject = NOTIFICATION_TEMPLATE.EMAIL_BETTING_SUMMARY.TITLE({
      streamName: summary.streamName,
    });

    try {
      await this.queueService.addEmailJob(
        {
          toAddress: [receiver.email],
          subject,
          params: {
            streamName: summary.streamName,
            fullName: receiver.username,
            rounds: summary.rounds,
            dashboardLink: `${dashboardLink}/betting-history`,
          },
        },
        EmailType.BettingStreamSummary,
      );

      // Only delete Redis keys after successful email queuing
      await this.bettingSummaryService.deleteBettingSummary(streamId, userId);
    } catch (error) {
      Logger.error(
        `Failed to queue Pick summary email for user ${userId} in stream ${streamId} - data preserved for retry`,
        error,
      );
    }
  }

  /**
   * Send email for collectIQ Pro subscription events
   */
  async sendProSubscriptionEmail(
    user: User,
    plan: string,
    event: 'activated' | 'cancelled',
  ) {
    try {
      if (!user.email || user.email.includes('@example.com')) return;

      const subject =
        event === 'activated'
          ? 'Welcome to collectIQ Pro! 🎉'
          : 'collectIQ Pro Subscription Cancelled';

      const message =
        event === 'activated'
          ? `Hi ${user.username}, welcome to collectIQ Pro! You now have access to exclusive items, 24-hour early access to new drops, and concierge support. Your ${plan} plan is now active.`
          : `Hi ${user.username}, your collectIQ Pro subscription has been cancelled. You will retain access until the end of your current billing period.`;

      const emailType =
        event === 'activated'
          ? EmailType.ProSubscriptionActivated
          : EmailType.ProSubscriptionCancelled;

      await this.queueService.addEmailJob(
        {
          toAddress: [user.email],
          subject,
          params: {
            fullName: user.username,
            message,
          },
        },
        emailType,
      );
    } catch (e) {
      Logger.error('Failed to send pro subscription email', e);
    }
  }

  /**
   * Send email when a concierge is assigned to a user
   */
  async sendConciergeAssignedEmail(user: User, conciergeName: string) {
    try {
      if (!user.email || user.email.includes('@example.com')) return;

      const subject = 'Your collectIQ Pro Concierge Has Been Assigned!';
      const message = `Your concierge is ${conciergeName} and they will be reaching out shortly!`;

      await this.queueService.addEmailJob(
        {
          toAddress: [user.email],
          subject,
          params: {
            fullName: user.username,
            conciergeName,
            message,
          },
        },
        EmailType.ConciergeAssigned,
      );
    } catch (e) {
      Logger.error('Failed to send concierge assigned email', e);
    }
  }
}
