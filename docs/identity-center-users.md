# Identity Center users

Users live in the Identity Center directory and are defined in `identityCenter.users` in
[config/landing-zone.ts](../config/landing-zone.ts). `lz-identity-center-access` creates them and their assignments.
Passwords and MFA devices are managed by Identity Center, not by the stack.

## Add, change or remove a user

1. Edit `identityCenter.users`, then deploy from the management account:

   ```bash
   npx cdk deploy lz-identity-center-access --exclusively --profile lz-admin
   ```

2. A new user has no password. With **Send email OTP** on (below), the first sign-in at the access portal emails a
   code and the user sets a password, then registers an MFA device.

- Changing `userName` or `email` creates a new user. The old one is retained without assignments; delete it in the console.
- Removing a user from config removes their assignments but retains the user; delete it in the console.

## Console settings

These aren't in the stack. Set them in the IAM Identity Center console (management account) when rebuilding:

- **Settings → Identity source**: Identity Center directory.
- **Settings → Authentication → Standard authentication**: **Send email OTP** on.
- **Settings → Authentication → Multi-factor authentication**:
  - Prompt users for MFA: **Every time they sign in (always-on)**.
  - Users can authenticate with: **Security keys and built-in authenticators** and **Authenticator apps**.
  - If a user does not yet have a registered MFA device: **Require them to register an MFA device at sign in**.

If you get locked out, sign in to the management account as root and fix Identity Center from its console.
