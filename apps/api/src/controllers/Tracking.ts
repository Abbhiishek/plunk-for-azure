import {Controller, Get} from '@overnightjs/core';
import type {Prisma} from '@plunk/db';
import {EmailStatus} from '@plunk/db';
import type {Request, Response} from 'express';
import signale from 'signale';

import {prisma} from '../database/prisma.js';
import {EventService} from '../services/EventService.js';
import {SecurityService} from '../services/SecurityService.js';

// 1x1 transparent GIF pixel
const TRANSPARENT_PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

/**
 * Tracking Controller
 * Handles email open tracking (via pixel) and click tracking (via redirect)
 */
@Controller('track')
export class Tracking {
  /**
   * GET /track/open/:emailId
   * Records an email open event and returns a 1x1 transparent GIF pixel
   */
  @Get('open/:emailId')
  public async trackOpen(req: Request, res: Response) {
    const {emailId} = req.params;

    // Always return the pixel immediately, process tracking async
    res.set({
      'Content-Type': 'image/gif',
      'Content-Length': String(TRANSPARENT_PIXEL.length),
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      Pragma: 'no-cache',
      Expires: '0',
    });
    res.status(200).end(TRANSPARENT_PIXEL);

    // Process tracking asynchronously
    try {
      const email = await prisma.email.findUnique({
        where: {id: emailId},
        include: {
          contact: true,
          project: true,
        },
      });

      if (!email) {
        return;
      }

      const now = new Date();
      const isFirstOpen = !email.openedAt;
      const updateData: Prisma.EmailUpdateInput = {
        opens: (email.opens || 0) + 1,
        status: EmailStatus.OPENED,
      };

      if (isFirstOpen) {
        updateData.openedAt = now;
      }

      await prisma.email.update({
        where: {id: email.id},
        data: updateData,
      });

      // Track event
      await EventService.trackEvent(email.projectId, 'email.opened', email.contactId, email.id, {
        subject: email.subject,
        from: email.from,
        fromName: email.fromName,
        messageId: email.messageId,
        templateId: email.templateId,
        campaignId: email.campaignId,
        sourceType: email.sourceType,
        openedAt: email.openedAt?.toISOString() || now.toISOString(),
        opens: (email.opens || 0) + 1,
        isFirstOpen,
      });

      // Update campaign stats on first open
      if (isFirstOpen && email.campaignId) {
        await prisma.campaign.update({
          where: {id: email.campaignId},
          data: {openedCount: {increment: 1}},
        });
      }
    } catch (error) {
      signale.error('[TRACKING] Error processing open event:', error);
    }
  }

  /**
   * GET /track/click/:emailId
   * Records an email click event and redirects to the original URL
   */
  @Get('click/:emailId')
  public async trackClick(req: Request, res: Response) {
    const {emailId} = req.params;
    const encodedUrl = req.query.url as string;

    if (!encodedUrl) {
      return res.status(400).send('Missing url parameter');
    }

    // Decode the original URL
    let originalUrl: string;
    try {
      originalUrl = Buffer.from(encodedUrl, 'base64').toString('utf-8');
    } catch {
      return res.status(400).send('Invalid url parameter');
    }

    // Redirect immediately
    res.redirect(302, originalUrl);

    // Process tracking asynchronously
    try {
      const email = await prisma.email.findUnique({
        where: {id: emailId},
        include: {
          contact: true,
          project: true,
        },
      });

      if (!email) {
        return;
      }

      const now = new Date();
      const isFirstClick = !email.clickedAt;
      const updateData: Prisma.EmailUpdateInput = {
        clicks: (email.clicks || 0) + 1,
        status: EmailStatus.CLICKED,
      };

      if (isFirstClick) {
        updateData.clickedAt = now;
      }

      await prisma.email.update({
        where: {id: email.id},
        data: updateData,
      });

      // Track event
      await EventService.trackEvent(email.projectId, 'email.clicked', email.contactId, email.id, {
        subject: email.subject,
        from: email.from,
        fromName: email.fromName,
        messageId: email.messageId,
        templateId: email.templateId,
        campaignId: email.campaignId,
        sourceType: email.sourceType,
        link: originalUrl,
        clickedAt: email.clickedAt?.toISOString() || now.toISOString(),
        clicks: (email.clicks || 0) + 1,
        isFirstClick,
      });

      // Update campaign stats on first click
      if (isFirstClick && email.campaignId) {
        await prisma.campaign.update({
          where: {id: email.campaignId},
          data: {clickedCount: {increment: 1}},
        });
      }
    } catch (error) {
      signale.error('[TRACKING] Error processing click event:', error);
    }
  }
}
