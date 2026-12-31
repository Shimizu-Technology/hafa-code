import { describe, expect, it } from 'vitest'
import type { CloudOrgInvitation } from './api'
import { deliveryLabel, invitationNotice } from './invitations'
import { noticeTone } from './notice'

const invitation = (delivery_status?: CloudOrgInvitation['delivery_status']): CloudOrgInvitation => ({ token: 't', role: 'student', expires_at: '2027-02-01T00:00:00Z', delivery_status })

describe('what a teacher hears about an invitation', () => {
  it.each([
    ['sent', 'Invitation sent. The link was copied too.', 'success'],
    ['failed', 'The email could not be sent. The link was copied, so you can send it yourself.', 'danger'],
    ['unknown', "We can't tell if the email went out. The link was copied, so you can send it yourself.", 'warning'],
    ['pending', 'Invitation created. The link was copied, so you can send it yourself.', 'success'],
    [undefined, 'Invitation created. The link was copied, so you can send it yourself.', 'success'],
  ] as const)('one invitation, %s', (status, text, tone) => {
    expect(invitationNotice([invitation(status)], 0, true)).toBe(text)
    expect(noticeTone(text)).toBe(tone)
  })

  it('says where the link is when it could not be copied', () => {
    const text = 'Invitation sent. The link is in the classroom panel too.'
    expect(invitationNotice([invitation('sent')], 0, false)).toBe(text)
    expect(noticeTone(text)).toBe('success')
  })

  it('counts a class', () => {
    expect(invitationNotice([invitation('sent'), invitation('sent')], 0, true)).toBe('2 invitations created. 2 sent.')
    expect(invitationNotice([invitation('pending'), invitation('pending')], 0, true)).toBe('2 invitations created. Copy the links from the classroom panel to send them yourself.')
    const mixed = invitationNotice([invitation('sent'), invitation('failed'), invitation('unknown')], 1, true)
    expect(mixed).toBe("3 invitations created. 1 sent. 1 could not be sent. We can't tell if 1 went out. 1 address could not be invited. Copy the links from the classroom panel to send them yourself.")
    expect(noticeTone(mixed)).toBe('danger')
  })

  it('names what became of the email in the list', () => {
    expect((['sent', 'failed', 'unknown', 'pending', 'queued', undefined] as const).map((status) => deliveryLabel(invitation(status))))
      .toEqual(['sent', 'not sent', 'may not have been sent', 'pending', 'pending', 'pending'])
  })
})
