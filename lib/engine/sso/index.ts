/**
 * lib/engine/sso - institutional single sign-on (Pass 11, BUILD-SPEC §14).
 *
 * Pure: ID-token claim validation, the authorization-code flow's shapes, and the
 * provisioning and role-elevation decisions. The signature verification, the
 * randomness and the network calls are the service's, because they need
 * `node:crypto` and a socket.
 *
 * The rule the whole module exists for: NO claim from an identity provider grants
 * authority until the server has verified the token it arrived in -
 * `provisioningDecision()` takes `verified` as an explicit argument rather than
 * assuming it, and reads no claim at all when it is false.
 */
export * from './types';
export * from './claims';
export * from './flow';
export * from './provisioning';
