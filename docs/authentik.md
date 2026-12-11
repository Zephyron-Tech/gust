# Sign-in through Authentik

Gust signs people in with Authentik over OpenID Connect (Better Auth's
generic OAuth plugin). Setup in Authentik, once:

1. **Applications → Providers → Create → OAuth2/OpenID Provider**
   - Name: `gust`
   - Client type: Confidential
   - Redirect URIs (strict):
     - `https://gust.zephyron.tech/api/auth/callback/authentik`
     - `http://localhost:3100/api/auth/callback/authentik` (local dev)
   - Scopes: `openid`, `email`, `profile` (the default profile scope carries `groups`)
     and `offline_access` (a refresh token: Gust re-reads the groups every
     5 minutes, see [security.md](security.md#role-freshness))
   - Signing key: the default certificate
2. **Directory → Groups**: create `gust-admin` (people who may change
   anything: deploy, roll back, read logs and app data, reveal secrets) and
   `gust-member` (read-only).
3. **Applications → Create**: name `Gust`, slug `gust`, provider `gust`.
   Then **Policy / Group / User Bindings → Bind existing group**: bind
   `gust-admin` and `gust-member`, **and nothing else** (no user bindings, no
   policies that let others in). Without bindings Authentik lets every user
   in. Gust refuses anyone in neither group anyway, but the binding keeps them
   from getting a token at all.
4. Put the values into Gust's environment (`apps/web/.env.local` locally):

```
AUTHENTIK_ISSUER=https://auth.zephyron.tech/application/o/gust/
AUTHENTIK_CLIENT_ID=<client id>
AUTHENTIK_CLIENT_SECRET=<client secret>
GUST_ADMIN_GROUP=gust-admin
GUST_MEMBER_GROUP=gust-member
```

The redirect URIs above were checked against Authentik 2026.5 and
Better Auth 1.7.

## Roles

The role comes from the `groups` claim at sign-in: `GUST_ADMIN_GROUP` makes
an admin, `GUST_MEMBER_GROUP` a member, neither refuses the sign-in (the login
page shows `not_in_gust_group`). After sign-in Gust asks Authentik again every
`GUST_ROLE_CHECK_SECONDS` (default 300): someone removed from `gust-admin`
loses admin within that time, someone removed from both groups (or deactivated,
so the refresh token is refused) is signed out everywhere. Sessions end after
24 hours regardless. An admin can also sign anyone out in Settings → Sessions.
Users who signed in before `offline_access` was added have no refresh token
and are signed out at their first re-check; they sign in again.

Better Auth drops `role` from `mapProfileToUser` because the field is not
user input (`input: false`, so nobody can set their own role through the
API). `apps/web/src/lib/auth.ts` therefore notes the role by email in
`mapProfileToUser` and writes it in the user create/update database hooks
that run in the same callback.

## When sign-in fails

- Gust allows 5 password sign-ins and 20 Authentik sign-ins a minute per
  address; the login page then says "Too many attempts".
- A failed callback returns to `/login?error=<code>`, and the page shows the
  reason.
- In dev the first load of `/login` compiles the page; the button does
  nothing until the page has loaded.

## Break-glass account

When Authentik itself is down, the email and password account still works.
It is created or reset with:

```bash
BREAK_GLASS_EMAIL=… BREAK_GLASS_PASSWORD=… pnpm --filter @gust/web auth:break-glass
```

Locally the script reads both from `apps/web/.env.local`. Without
`BREAK_GLASS_PASSWORD` it reads the password from stdin. Self sign-up is off;
this script is the only way to create a password account. In production only
this step has the password; the web container never gets it. Sign-ins with it
are audited like any other (`auth.sign-in`, `auth.sign-in-failed`).
