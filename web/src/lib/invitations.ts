import type { CloudOrgInvitation } from './api'

const LABELS: Record<string, string> = { failed: 'not sent', sent: 'sent', unknown: 'may not have been sent' }

export function deliveryLabel(invitation: CloudOrgInvitation) {
  return LABELS[invitation.delivery_status ?? ''] ?? 'pending'
}

/** What to tell the teacher after inviting: what became of each email, and where the links are. */
export function invitationNotice(invitations: CloudOrgInvitation[], refused: number, copied: boolean) {
  if (invitations.length === 1 && !refused) {
    const link = copied ? 'The link was copied' : 'The link is in the classroom panel'
    switch (invitations[0].delivery_status) {
      case 'sent': return `Invitation sent. ${link} too.`
      case 'failed': return `The email could not be sent. ${link}, so you can send it yourself.`
      case 'unknown': return `We can't tell if the email went out. ${link}, so you can send it yourself.`
      default: return `Invitation created. ${link}, so you can send it yourself.`
    }
  }
  const count = (status: string) => invitations.filter((invitation) => invitation.delivery_status === status).length
  const [sent, failed, unknown] = ['sent', 'failed', 'unknown'].map(count)
  const parts = [
    `${invitations.length} invitation${invitations.length === 1 ? '' : 's'} created.`,
    sent && `${sent} sent.`,
    failed && `${failed} could not be sent.`,
    unknown && `We can't tell if ${unknown} went out.`,
    refused && `${refused} address${refused === 1 ? '' : 'es'} could not be invited.`,
    sent < invitations.length && 'Copy the links from the classroom panel to send them yourself.',
  ]
  return parts.filter(Boolean).join(' ')
}
