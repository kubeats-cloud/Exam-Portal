/**
 * Safe Exam Browser lockdown (Pass 11, BUILD-SPEC §14: "SEB lockdown
 * (server-side key verification)").
 *
 * SEB is a kiosk browser that locks a lab machine down to one exam. Its
 * server-side half is a shared secret and a hash:
 *
 *   * the **Config Key (CK)** identifies the *configuration* a client is running.
 *     SEB sends `SHA-256(request URL + CK)` in `X-SafeExamBrowser-ConfigKeyHash`.
 *   * the **Browser Exam Key (BEK)** identifies the *build* as well as the
 *     configuration, so it changes when SEB itself is upgraded. SEB sends
 *     `SHA-256(request URL + BEK)` in `X-SafeExamBrowser-RequestHash`.
 *
 * Both are the same arithmetic over different secrets, which is why this module
 * treats them as one mechanism with two key kinds. The server recomputes the
 * hash from the URL it actually served and the key it holds, so a forged header
 * cannot pass: the attacker would need the key, not the hash.
 *
 * ## What SEB does NOT prove — read this before relying on it
 *
 * A Config Key can be reproduced by anyone who holds the `.seb` file, because it
 * is derived from the configuration itself. A `.seb` file distributed to a lab is
 * therefore a shared secret in the weakest sense: one leaked copy lets a
 * determined candidate compute valid hashes from an ordinary browser. The
 * Browser Exam Key is a little better (it also covers the SEB build) and no
 * better in kind.
 *
 * So SEB raises the cost of cheating; it does not make the browser trustworthy.
 * For the highest stakes it is paired with **supervised invigilation** — a person
 * in the room, Pass 5's integrity signals, and Pass 9's identity capture — and
 * never relied on alone. `describeSebAssurance()` says this in the words a staff
 * member reads before switching it on, and the verification document says it
 * again.
 */

/** The request headers SEB populates, in the order they are preferred. */
export const SEB_CONFIG_KEY_HEADER = 'x-safeexambrowser-configkeyhash';
export const SEB_REQUEST_HASH_HEADER = 'x-safeexambrowser-requesthash';

/**
 * The WKWebView variant.
 *
 * On macOS and iOS, SEB runs pages in a WKWebView that does **not** add the
 * headers above. The documented substitute is a JavaScript API —
 * `SafeExamBrowser.security.configKey` / `.browserExamKey` after
 * `updateKeys()` — from which the page computes the same hash and sends it
 * itself. These are the header names this application's runner uses for that,
 * and accepting them is no weaker than accepting SEB's own: the hash still has to
 * match one the server computes from a key it holds.
 */
export const SEB_JS_CONFIG_KEY_HEADER = 'x-seb-config-key-hash';
export const SEB_JS_REQUEST_HASH_HEADER = 'x-seb-request-hash';

export type SebKeyKind = 'config_key' | 'browser_exam_key';

/**
 * `exam_versions.settings_jsonb.seb` — the per-exam POLICY.
 *
 * The policy is frozen with the version and is not a secret. The KEYS live in
 * `exam_seb_configs`, a table with no `authenticated` grant at all, because a
 * candidate who can read the Config Key can compute valid hashes from any
 * browser — Pass 6's rule that bytes are protected by a table, not by a careful
 * query.
 *
 * snake_case to match the `integrity` and `proctoring` blocks; `lib/contracts`
 * accepts camelCase on input.
 */
export interface SebSettings {
  /** Refuse every exam request that does not carry a valid SEB hash. */
  require_seb: boolean;
  /** Which key kinds are accepted. Empty means "any key the exam has". */
  accept_keys: SebKeyKind[];
  /**
   * Accept the WKWebView JS-API headers as well as SEB's own.
   *
   * On by default: without it, every macOS and iOS candidate is refused, and
   * "the Mac lab cannot sit the exam" is a worse failure than the marginal
   * difference in assurance (the hash is checked identically either way).
   */
  allow_js_api: boolean;
  /** Shown to a candidate who arrives in an ordinary browser. */
  download_note: string;
  /** Quit password REQUIRED to leave SEB, stored only as a hash in the config. */
  quit_password_set: boolean;
}

export const DEFAULT_SEB_SETTINGS: SebSettings = {
  require_seb: false,
  accept_keys: [],
  allow_js_api: true,
  download_note: '',
  quit_password_set: false,
};

export const MAX_DOWNLOAD_NOTE_LENGTH = 1000;

/** The keys an exam version holds. Never leaves the server. */
export interface SebKeySet {
  /** 64 lowercase hex characters, or null when the exam has no Config Key. */
  configKey: string | null;
  /** Zero or more Browser Exam Keys — one per SEB build in use at the centre. */
  browserExamKeys: readonly string[];
}

export type SebRefusal =
  /** SEB is required and the request carried no hash at all. */
  | 'no_seb_header'
  /** A hash arrived but matched nothing the server computed. */
  | 'hash_mismatch'
  /** SEB is required and the exam has no key to verify against. */
  | 'no_keys_configured'
  /** A hash arrived in a form this exam does not accept. */
  | 'key_kind_not_accepted';

export type SebVerdict =
  | {
      required: true;
      accepted: true;
      /** Which key matched, for the audit trail. */
      matched: SebKeyKind;
      /** True when the hash came from the WKWebView JS API rather than SEB itself. */
      viaJsApi: boolean;
    }
  | {
      required: true;
      accepted: false;
      reason: SebRefusal;
      /** A sentence for whoever is looking at the refusal. */
      message: string;
    }
  | {
      /** The exam does not ask for SEB: every request is accepted unchanged. */
      required: false;
      accepted: true;
    };

/** What the runner and the staff console are told about an exam's SEB policy. */
export interface SebPolicyView {
  required: boolean;
  allowJsApi: boolean;
  acceptKeys: SebKeyKind[];
  downloadNote: string;
  /** True when a key exists, so staff can see a configured-but-keyless exam. */
  hasConfigKey: boolean;
  browserExamKeyCount: number;
}
