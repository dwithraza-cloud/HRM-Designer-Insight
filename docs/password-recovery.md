# Insight HRM password recovery (owner-managed)

From the existing sign-in screen, **Forgot password?** asks for the HRM work email. Eligible existing admin, manager, and employee accounts use the same flow. The private recovery mailbox receives a **Reset password** button for the account named in that email. The recipient approves by using the button; clicking the button simply opens the form. It does not change the password. Only submitting the new password on the HRM site performs the reset. The button cannot select another account, change roles, create an account, or enable a disabled account.

## Before enabling

1. Confirm the recovery inbox is controlled by the authorized HRM owner only, with two-step verification and no forwarding or shared delegation. Use the requested address only after control is verified. For the initial live test, use a dedicated test account with no real employee data.
2. Use Node 22 or later for the Vercel project. Confirm you are working on the existing Vercel HRM scope and Firebase database supporting the production login; do not migrate or create a parallel organization.
3. Run the checks below. Review and land the patch with recovery still disabled. Deploy the updated Firestore rules on the existing HRM database so that sessions predating a reset cannot read data. Verify employee, manager, and admin sign-in and their existing access before enabling the recovery route. Check that the Firebase service account can update credentials and revoke Auth sessions; never broaden client-side rules to make recovery work.
4. Enable the Gmail API for a dedicated OAuth client. Authorize only https://www.googleapis.com/auth/gmail.send with offline access as the owner of the recovery Gmail mailbox. Use a durable production grant, not a temporary testing grant. The owner inbox is also the sender because Sent mail contains reset links. Never share credentials or links in chat, logs or GitHub. Revoke the grant and disable recovery if mailbox control changes.

Production-only Vercel variables:

| Variable | Value |
| --- | --- |
| HRM_RECOVERY_ORIGIN | https://hrm-designer-insight.vercel.app (no trailing slash) |
| HRM_RECOVERY_EMAIL | Confirmed owner recovery inbox |
| HRM_GMAIL_CLIENT_ID | Dedicated Google OAuth client ID |
| HRM_GMAIL_CLIENT_SECRET | Sensitive OAuth client secret |
| HRM_GMAIL_REFRESH_TOKEN | Sensitive offline grant for the same owner Gmail account |
| HRM_PASSWORD_RECOVERY_ENABLED | true only after the above checks and approval of the email template |
| Existing Firebase settings | Keep existing values; do not place secrets in any VITE_ variable |

Activate the environment flag and redeploy only after the owner confirms the sender and recipient. Request a link for the test account, verify the button in the owner inbox, reset using the test account, verify the new login and that the old session is denied, and check that the original link fails on a second attempt. Do not test using the owner's only admin account. Disable the flag and redeploy if validation fails; leave the strengthened Firestore rules in place.

## Controls

- The client receives a generic response for eligible, unknown, duplicate, disabled, or rate-limited request emails. Delivery is deferred. The allowed recipient and HRM link origin are server-side configuration.
- Per-IP, per-account, and global request limits bound requests to the shared recovery inbox. Email and IP keys are hashed. Firestore TTL on expiresAt is optional housekeeping for the server-only _password_reset_tokens and _password_recovery_limits collections; expiry is enforced even before TTL deletion.
- Tokens use 32 random bytes. Only token digests are stored. The URL fragment is removed from the browser address bar and kept in memory, not local storage. Do not add third-party scripts, tracking, or session replay on the password reset page.
- The reset transaction verifies the original account, matching email and role, current credential, expiry, and unused status. It sets the password hash, consumes the token, and marks sessions older than the reset for rejection. Firebase refresh tokens are also revoked. A prior outstanding link becomes invalid as soon as the password changes.
- Nothing is emailed or reset in the local tests. The feature stays off without explicit server-side enablement. This change does not recover an existing password or change a live account until the authorized owner completes a reset.

## Checks

    npm ci
    npm run test:recovery
    npm run lint
    npm run build

Email draft (the account and role are filled in for the specific request):

**Subject:** Insight HRM password reset request

A password reset was requested for [work email] ([role]).

If you recognize and approve this request: **Reset password**

This link works once and expires after 30 minutes. If you did not expect this request, ignore this email. No password has changed.
