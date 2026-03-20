import {Controller, Post} from '@overnightjs/core';
import type {Prisma} from '@plunk/db';
import {EmailStatus} from '@plunk/db';
import type {Request, Response} from 'express';
import signale from 'signale';

import {prisma} from '../database/prisma.js';
import {EventService} from '../services/EventService.js';
import {NtfyService} from '../services/NtfyService.js';
import {SecurityService} from '../services/SecurityService.js';
import {CatchAsync} from '../utils/asyncHandler.js';

/**
 * Webhooks Controller
 * Handles incoming webhooks from external services (Azure Event Grid)
 */
@Controller('webhooks')
export class Webhooks {
  /**
   * Receive Event Grid webhook notifications from Azure Communication Services
   * Handles delivery reports: Delivered, Failed, Quarantined, Suppressed
   */
  @Post('eventgrid')
  @CatchAsync
  public async receiveEventGridWebhook(req: Request, res: Response) {
    try {
      const events = Array.isArray(req.body) ? req.body : [req.body];

      for (const event of events) {
        // Handle Event Grid subscription validation handshake
        if (event.eventType === 'Microsoft.EventGrid.SubscriptionValidationEvent') {
          signale.info('[WEBHOOK] Event Grid subscription validation received');
          const validationCode = event.data?.validationCode;
          if (validationCode) {
            return res.status(200).json({validationResponse: validationCode});
          }
          return res.status(400).json({error: 'Missing validationCode'});
        }

        // Handle ACS email delivery reports
        if (event.eventType === 'Microsoft.Communication.EmailDeliveryReportReceived') {
          const data = event.data;
          const messageId = data?.messageId;
          const deliveryStatus = data?.status;

          if (!messageId) {
            signale.warn('[WEBHOOK] No messageId found in Event Grid notification');
            continue;
          }

          // Look up email by ACS messageId
          const email = await prisma.email.findUnique({
            where: {messageId},
            include: {
              contact: true,
              project: true,
            },
          });

          if (!email) {
            signale.warn(`[WEBHOOK] Email not found for messageId: ${messageId}`);
            continue;
          }

          const now = new Date();
          const updateData: Prisma.EmailUpdateInput = {};

          // Base event data
          const baseEventData = {
            subject: email.subject,
            from: email.from,
            fromName: email.fromName,
            messageId: email.messageId,
            templateId: email.templateId,
            campaignId: email.campaignId,
            sourceType: email.sourceType,
          };
          let eventData: Record<string, unknown> = baseEventData;
          let eventName = '';

          switch (deliveryStatus) {
            case 'Delivered':
              signale.success(`[WEBHOOK] Delivery confirmed for ${email.contact.email} from ${email.project.name}`);
              updateData.status = EmailStatus.DELIVERED;
              updateData.deliveredAt = now;
              eventName = 'email.delivered';
              eventData = {
                ...baseEventData,
                deliveredAt: now.toISOString(),
              };

              // Update campaign stats
              if (email.campaignId) {
                await prisma.campaign.update({
                  where: {id: email.campaignId},
                  data: {deliveredCount: {increment: 1}},
                });
              }
              break;

            case 'Failed': {
              signale.warn(`[WEBHOOK] Delivery failed for ${email.contact.email} from ${email.project.name}`);
              updateData.status = EmailStatus.BOUNCED;
              updateData.bouncedAt = now;
              eventName = 'email.bounced';
              eventData = {
                ...baseEventData,
                bounceType: 'Permanent',
                bouncedAt: now.toISOString(),
                deliveryStatusDetails: data?.deliveryStatusDetails,
              };

              // Unsubscribe contact on permanent failure
              await prisma.contact.update({
                where: {id: email.contactId},
                data: {subscribed: false},
              });

              // Send notification
              await NtfyService.notifyEmailBounce(email.project.name, email.projectId, email.contact.email, 'Permanent');

              // Update campaign stats
              if (email.campaignId) {
                await prisma.campaign.update({
                  where: {id: email.campaignId},
                  data: {bouncedCount: {increment: 1}},
                });
              }

              // Check security limits
              await SecurityService.checkAndEnforceSecurityLimits(email.projectId);
              break;
            }

            case 'Quarantined':
              signale.warn(`[WEBHOOK] Email quarantined for ${email.contact.email} from ${email.project.name}`);
              updateData.status = EmailStatus.COMPLAINED;
              updateData.complainedAt = now;
              eventName = 'email.complained';
              eventData = {
                ...baseEventData,
                complainedAt: now.toISOString(),
              };

              // Unsubscribe contact on quarantine (treated as complaint)
              await prisma.contact.update({
                where: {id: email.contactId},
                data: {subscribed: false},
              });

              // Send notification
              await NtfyService.notifyEmailComplaint(email.project.name, email.projectId, email.contact.email);

              // Check security limits
              await SecurityService.checkAndEnforceSecurityLimits(email.projectId);
              break;

            case 'Suppressed':
              signale.warn(`[WEBHOOK] Email suppressed for ${email.contact.email} from ${email.project.name}`);
              updateData.status = EmailStatus.BOUNCED;
              updateData.bouncedAt = now;
              eventName = 'email.bounced';
              eventData = {
                ...baseEventData,
                bounceType: 'Suppressed',
                bouncedAt: now.toISOString(),
              };

              // Unsubscribe contact on suppression
              await prisma.contact.update({
                where: {id: email.contactId},
                data: {subscribed: false},
              });

              await NtfyService.notifyEmailBounce(
                email.project.name,
                email.projectId,
                email.contact.email,
                'Suppressed',
              );

              // Update campaign stats
              if (email.campaignId) {
                await prisma.campaign.update({
                  where: {id: email.campaignId},
                  data: {bouncedCount: {increment: 1}},
                });
              }

              await SecurityService.checkAndEnforceSecurityLimits(email.projectId);
              break;

            default:
              signale.warn(`[WEBHOOK] Unknown delivery status: ${deliveryStatus}`);
              continue;
          }

          // Update email record
          if (Object.keys(updateData).length > 0) {
            await prisma.email.update({
              where: {id: email.id},
              data: updateData,
            });
          }

          // Track event
          if (eventName) {
            await EventService.trackEvent(email.projectId, eventName, email.contactId, email.id, eventData);
          }

          signale.success(`[WEBHOOK] Processed ${deliveryStatus} event for email ${email.id}`);
        }
      }

      return res.status(200).json({success: true});
    } catch (error) {
      signale.error('[WEBHOOK] Error processing Event Grid webhook:', error);
      // Always return 200 to prevent Event Grid from retrying
      return res.status(200).json({success: true});
    }
  }
}
