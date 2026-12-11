# ID-JAG in the auth example

An ID-JAG
([draft-ietf-oauth-identity-assertion-authz-grant](https://datatracker.ietf.org/doc/draft-ietf-oauth-identity-assertion-authz-grant/))
is a short-lived JWT (`typ: oauth-id-jag+jwt`) in which an enterprise identity
provider grants an agent access to another application on behalf of a person
it has signed in, presented with the RFC 7523 `jwt-bearer` grant. Where a WAG's
`sub` is the agent, an ID-JAG's `sub` is the person: the token the Control
Plane mints acts for that person, as a `customer` member, with the
application's agent as the actor.

Here the sample is the enterprise IdP (`/idjag`). `POST /api/idjag/token`:

1. reads the Control Plane's issuer from
   `{CP}/.well-known/oauth-authorization-server`;
2. signs an ID-JAG: `iss: ENTERPRISE_IDP_ISSUER`, `sub` from the request's
   `user` (default `alice`), `aud` the Control Plane's issuer,
   `client_id: IDJAG_CLIENT_ID`, 5-minute `exp`, random `jti`, optional `scope`
   and `email`;
3. posts it to `{CP}/v1/oauth/token` as
   `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer` with `client_id`,
   `client_secret` (`IDJAG_CLIENT_SECRET`) and `project`.

The CP authenticates the application, checks that the ID-JAG names it in
`client_id` and the CP in `aud`, verifies it against
`{ENTERPRISE_IDP_ISSUER}/.well-known/jwks.json`, served by
`/api/enterprise/.well-known/jwks.json`, refuses a reused `jti`, caps the
`scope` claim to the application's ceiling, and returns
`{access_token, token_type, expires_in, scope, dp_url}`. An ID-JAG may also name
`resource`, which must then be the project's Data Plane `/v1/mcp`. The same
person resolves to the same member every time (`{application_idp_id}:{sub}`).
The page runs a task with the token like the other modes; its prompt asks the
agent which member it acts as.

Register the IdP on a `jwks` application (`scripts/setup.sh` creates "Auth
example enterprise IdP" and does this):

```bash
introspection applications create --type jwks --name "Auth example enterprise IdP"
# → client_id → IDJAG_CLIENT_ID (note the printed `id` for --app below)
introspection applications secrets create --app <application id> --name auth-example
# → secret → IDJAG_CLIENT_SECRET
introspection applications idps create --app <application id> \
  --issuer http://localhost:3200/api/enterprise
```

A registration with no `--grant-profile` is an end-user federation, which is
what an ID-JAG needs; a `wag` registration is never read for one. The signing
key is generated at startup unless `ENTERPRISE_IDP_PRIVATE_JWK` holds a private
EC P-256 JWK. The issuer must be reachable from the CP; for a CP in Docker, run
`scripts/setup.sh --platform-issuer http://host.docker.internal:3200/api/workload`,
which moves this issuer to the same host.

The platform verifies ID-JAGs; it does not yet issue them to partners. To call
a partner as a person, use the identity assertion (`/jwks` and `/api/mcp`); to
call one as the runtime, use a WAG (above).
