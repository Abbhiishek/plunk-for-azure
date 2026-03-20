import {EmailClient} from '@azure/communication-email';
import type {EmailMessage, EmailAttachment} from '@azure/communication-email';
import {CommunicationServiceManagementClient} from '@azure/arm-communication';
import {ClientSecretCredential} from '@azure/identity';
import signale from 'signale';

import {
  AZURE_CLIENT_ID,
  AZURE_CLIENT_SECRET,
  AZURE_COMMUNICATION_CONNECTION_STRING,
  AZURE_COMMUNICATION_SERVICE_NAME,
  AZURE_EMAIL_SERVICE_NAME,
  AZURE_RESOURCE_GROUP,
  AZURE_SUBSCRIPTION_ID,
  AZURE_TENANT_ID,
  DASHBOARD_URI,
} from '../app/constants.js';

/**
 * Azure Communication Services Email Client
 */
const emailClient = new EmailClient(AZURE_COMMUNICATION_CONNECTION_STRING);

/**
 * Azure ARM API credential and client for domain management
 */
const credential = new ClientSecretCredential(AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET);
const armClient = new CommunicationServiceManagementClient(credential, AZURE_SUBSCRIPTION_ID);

interface SendEmailParams {
  from: {
    name: string;
    email: string;
  };
  to: string[] | {name?: string; email: string}[];
  content: {
    subject: string;
    html: string;
  };
  reply?: string;
  headers?: Record<string, string> | null;
  attachments?:
    | {
        filename: string;
        content: string; // Base64 encoded
        contentType: string;
        contentId?: string;
        disposition?: 'attachment' | 'inline';
      }[]
    | null;
}

/**
 * Send an email via Azure Communication Services
 */
export async function sendEmail({
  from,
  to,
  content,
  reply,
  headers,
  attachments,
}: SendEmailParams): Promise<{messageId: string}> {
  // Check if the body contains an unsubscribe link
  const regex = /unsubscribe\/([a-f\d-]+)"/;
  const containsUnsubscribeLink = regex.exec(content.html);

  // Build custom headers
  const customHeaders: Record<string, string> = {};
  if (headers) {
    Object.assign(customHeaders, headers);
  }
  if (containsUnsubscribeLink?.[1]) {
    const unsubscribeId = containsUnsubscribeLink[1];
    customHeaders['List-Unsubscribe'] = `<${DASHBOARD_URI}/unsubscribe/${unsubscribeId}>`;
  }

  // Format recipients
  const recipients = to.map(recipient => {
    if (typeof recipient === 'string') {
      return {address: recipient};
    }
    return {
      address: recipient.email,
      displayName: recipient.name,
    };
  });

  // Format attachments for ACS
  const acsAttachments: EmailAttachment[] = [];
  if (attachments && attachments.length > 0) {
    for (const attachment of attachments) {
      const acsAttachment: EmailAttachment = {
        name: attachment.filename,
        contentType: attachment.contentType,
        contentInBase64: attachment.content,
      };
      if (attachment.disposition === 'inline' && attachment.contentId) {
        acsAttachment.contentId = attachment.contentId;
      }
      acsAttachments.push(acsAttachment);
    }
  }

  // Build email message
  const message: EmailMessage = {
    senderAddress: from.email,
    content: {
      subject: content.subject,
      html: content.html,
    },
    recipients: {
      to: recipients,
    },
    headers: Object.keys(customHeaders).length > 0 ? customHeaders : undefined,
    attachments: acsAttachments.length > 0 ? acsAttachments : undefined,
    replyTo: reply ? [{address: reply}] : undefined,
  };

  // Send via ACS (polling until done)
  const poller = await emailClient.beginSend(message);
  const result = await poller.pollUntilDone();

  if (result.status !== 'Succeeded' || !result.id) {
    const errorMsg = result.error?.message || `Email send failed with status: ${result.status}`;
    throw new Error(errorMsg);
  }

  return {messageId: result.id};
}

/**
 * DNS record returned from ACS domain verification
 */
interface DnsRecord {
  type: string;
  name: string;
  value: string;
  ttl?: number;
}

/**
 * Verify a domain and get DNS records for configuration
 * Creates a custom domain resource under the ACS email service and initiates verification
 */
export async function verifyDomain(domain: string): Promise<DnsRecord[]> {
  // Create or update the custom domain resource
  const domainResource = await armClient.domains.beginCreateOrUpdate(
    AZURE_RESOURCE_GROUP,
    AZURE_EMAIL_SERVICE_NAME,
    domain,
    {
      location: 'global',
      domainManagement: 'CustomerManaged',
    },
  );

  const result = await domainResource.pollUntilDone();

  // Initiate domain verification
  try {
    const verifyPoller = await armClient.domains.beginInitiateVerification(
      AZURE_RESOURCE_GROUP,
      AZURE_EMAIL_SERVICE_NAME,
      domain,
      {verificationType: 'Domain'},
    );
    await verifyPoller.pollUntilDone();
  } catch (error) {
    signale.warn(`[ACS] Domain verification initiation for ${domain}:`, error);
  }

  // Also initiate SPF verification
  try {
    const spfPoller = await armClient.domains.beginInitiateVerification(
      AZURE_RESOURCE_GROUP,
      AZURE_EMAIL_SERVICE_NAME,
      domain,
      {verificationType: 'SPF'},
    );
    await spfPoller.pollUntilDone();
  } catch (error) {
    signale.warn(`[ACS] SPF verification initiation for ${domain}:`, error);
  }

  // Also initiate DKIM verification
  try {
    const dkimPoller = await armClient.domains.beginInitiateVerification(
      AZURE_RESOURCE_GROUP,
      AZURE_EMAIL_SERVICE_NAME,
      domain,
      {verificationType: 'DKIM'},
    );
    await dkimPoller.pollUntilDone();
  } catch (error) {
    signale.warn(`[ACS] DKIM verification initiation for ${domain}:`, error);
  }

  // Also initiate DKIM2 verification
  try {
    const dkim2Poller = await armClient.domains.beginInitiateVerification(
      AZURE_RESOURCE_GROUP,
      AZURE_EMAIL_SERVICE_NAME,
      domain,
      {verificationType: 'DKIM2'},
    );
    await dkim2Poller.pollUntilDone();
  } catch (error) {
    signale.warn(`[ACS] DKIM2 verification initiation for ${domain}:`, error);
  }

  // Extract DNS records from the domain resource
  return extractDnsRecords(result, domain);
}

/**
 * Extract DNS records from an ACS domain resource
 */
function extractDnsRecords(domainResource: {verificationRecords?: Record<string, unknown>}, domain: string): DnsRecord[] {
  const records: DnsRecord[] = [];
  const verificationRecords = domainResource.verificationRecords as Record<string, {type?: string; name?: string; value?: string; ttl?: number}> | undefined;

  if (!verificationRecords) {
    return records;
  }

  // Domain verification TXT record
  if (verificationRecords.Domain) {
    records.push({
      type: verificationRecords.Domain.type || 'TXT',
      name: verificationRecords.Domain.name || domain,
      value: verificationRecords.Domain.value || '',
      ttl: verificationRecords.Domain.ttl,
    });
  }

  // SPF TXT record
  if (verificationRecords.SPF) {
    records.push({
      type: verificationRecords.SPF.type || 'TXT',
      name: verificationRecords.SPF.name || domain,
      value: verificationRecords.SPF.value || '',
      ttl: verificationRecords.SPF.ttl,
    });
  }

  // DKIM CNAME record
  if (verificationRecords.DKIM) {
    records.push({
      type: verificationRecords.DKIM.type || 'CNAME',
      name: verificationRecords.DKIM.name || `selector1-azurecomm-prod-net._domainkey.${domain}`,
      value: verificationRecords.DKIM.value || '',
      ttl: verificationRecords.DKIM.ttl,
    });
  }

  // DKIM2 CNAME record
  if (verificationRecords.DKIM2) {
    records.push({
      type: verificationRecords.DKIM2.type || 'CNAME',
      name: verificationRecords.DKIM2.name || `selector2-azurecomm-prod-net._domainkey.${domain}`,
      value: verificationRecords.DKIM2.value || '',
      ttl: verificationRecords.DKIM2.ttl,
    });
  }

  return records;
}

/**
 * Get verification status for multiple domains
 */
export async function getIdentities(domains: string[]): Promise<{domain: string; status: string}[]> {
  const results: {domain: string; status: string}[] = [];

  for (const domain of domains) {
    try {
      const domainResource = await armClient.domains.get(
        AZURE_RESOURCE_GROUP,
        AZURE_EMAIL_SERVICE_NAME,
        domain,
      );

      // Map ACS domain provisioning status to simple status
      const verificationState = domainResource.verificationStates;
      const domainVerification = verificationState?.DomainVerification;

      let status = 'NotStarted';
      if (domainVerification?.status === 'Verified') {
        status = 'Success';
      } else if (domainVerification?.status === 'VerificationFailed') {
        status = 'Failed';
      } else if (
        domainVerification?.status === 'VerificationRequested' ||
        domainVerification?.status === 'VerificationInProgress'
      ) {
        status = 'Pending';
      }

      results.push({domain, status});
    } catch (error: unknown) {
      const restError = error as {statusCode?: number};
      if (restError.statusCode === 404) {
        results.push({domain, status: 'NotStarted'});
      } else {
        signale.error(`[ACS] Failed to get identity for ${domain}:`, error);
        results.push({domain, status: 'NotStarted'});
      }
    }
  }

  return results;
}

/**
 * Get domain verification attributes (DNS records + status)
 */
export async function getDomainVerificationAttributes(domain: string) {
  try {
    const domainResource = await armClient.domains.get(
      AZURE_RESOURCE_GROUP,
      AZURE_EMAIL_SERVICE_NAME,
      domain,
    );

    const verificationState = domainResource.verificationStates;
    const domainVerification = verificationState?.DomainVerification;

    let status = 'NotStarted';
    if (domainVerification?.status === 'Verified') {
      status = 'Success';
    } else if (domainVerification?.status === 'VerificationFailed') {
      status = 'Failed';
    } else if (
      domainVerification?.status === 'VerificationRequested' ||
      domainVerification?.status === 'VerificationInProgress'
    ) {
      status = 'Pending';
    }

    const records = extractDnsRecords(domainResource, domain);

    return {
      domain,
      records,
      status,
    };
  } catch (error: unknown) {
    const restError = error as {statusCode?: number};
    if (restError.statusCode === 404) {
      return {domain, records: [], status: 'NotStarted'};
    }
    throw error;
  }
}

/**
 * Delete a domain identity from Azure Communication Services
 */
export async function deleteIdentity(domain: string): Promise<void> {
  try {
    // First unlink from the communication service
    try {
      await armClient.communicationServices.beginUpdate(
        AZURE_RESOURCE_GROUP,
        AZURE_COMMUNICATION_SERVICE_NAME,
        {},
      );
    } catch {
      // Ignore unlinking errors
    }

    // Delete the domain resource
    const poller = await armClient.domains.beginDelete(
      AZURE_RESOURCE_GROUP,
      AZURE_EMAIL_SERVICE_NAME,
      domain,
    );
    await poller.pollUntilDone();
  } catch (error: unknown) {
    const restError = error as {statusCode?: number};
    if (restError.statusCode === 404) {
      signale.info(`[ACS] Domain ${domain} already deleted`);
      return;
    }
    throw error;
  }
}
