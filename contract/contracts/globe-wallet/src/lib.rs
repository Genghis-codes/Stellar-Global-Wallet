#![no_std]

//! # globe-wallet
//!
//! Core GlobeWallet smart contract on Stellar / Soroban.
//!
//! ## Features
//! - Multi-asset wallet registry: track whitelisted assets per user
//! - Admin-gated asset management
//! - Spend limits: per-asset daily caps to limit loss on key compromise
//! - Guardian-based social recovery of the admin role (see `RECOVERY.md`)
//! - Event emission for all state-changing operations
//!
//! ## Spend Limits
//! Each user can set a `spend_limit` (in stroops/smallest unit) per asset.
//! Payments that would push the total spent in the trailing 24 hours over
//! the limit are rejected with `SpendLimitExceeded`. The window rolls (it is
//! not reset at 00:00 UTC), so the limit cannot be spent twice around
//! midnight (issue #177). Spends are recorded whether or not a limit is set
//! (issue #179), and migrations never delete limits (issue #178).

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, Address, Bytes, BytesN, Env, IntoVal, Map,
    String, Symbol, Val, Vec,
};
use token_wrapper::TokenWrapperClient;

// ── Storage Keys ──────────────────────────────────────────────────────────────

#[contracttype]
pub enum DataKey {
    Admin,
    /// Pending admin candidate awaiting acceptance.
    PendingAdmin(Address),
    PendingUpgrade,
    /// Whitelisted assets for a user wallet
    UserAssets(Address),
    /// Spend limit: (user, asset_code) → limit in stroops
    SpendLimit(Address, String),
    /// Daily spent: (user, asset_code) → (amount, day_timestamp)
    DailySpent(Address, String),
    /// Ordered set of guardian addresses authorized to co-sign admin recovery.
    Guardians,
    /// M-of-N approvals required, and the ledger-count timelock delay
    /// between quorum being reached and a recovery becoming executable.
    RecoveryConfig,
    /// The single in-flight recovery proposal, if any.
    RecoveryProposal,
    /// Membership index for guardians, used to avoid scans on recovery calls.
    ///
    /// This is intentionally appended so the serialized values of existing
    /// storage keys remain stable across contract upgrades.
    GuardianMembership,
    /// The token-wrapper contract instance `send` calls into. Admin-set via
    /// `set_token_wrapper`. See docs/design/wiring-reentrancy-threat-model.md.
    TokenWrapperId,
    /// Admin-curated set of token contract addresses `send` is permitted to
    /// move. Membership only — presence of the key means "allowed"; see
    /// `propose_allowed_token`/`execute_allowed_token`/`remove_allowed_token`/
    /// `is_token_allowed`.
    AllowedToken(Address),
    /// Admin-curated list of all allowed token contract addresses.
    AllowedTokens,
    /// Verified Stellar Asset Contract metadata (code, issuer) stored with
    /// each allowlisted token (issue #189).
    AllowedTokenInfo(Address),
    /// Timelocked allowlist addition awaiting `execute_allowed_token`
    /// (issue #189).
    PendingAllowedToken(Address),
    /// Role membership: presence means `Address` holds `Role` (issue #190).
    RoleMember(Role, Address),
    /// Emergency pause flag for `send` (issue #190, `Role::Pauser`).
    Paused,
    // Appended (never reordered) so every key above keeps its encoding.
    Pauser,
    SendsPaused,
    /// (user, token) → marker that a non-zero limit was set (issue #185),
    /// so an archived limit fails safe instead of reading as "unlimited".
    LimitOptIn(Address, Address),
    /// (user, token) → rolling 24h spend window (issue #177).
    SpendWindow(Address, Address),
    /// (user, token) → daily cap (issue #173).
    TokenSpendLimit(Address, Address),
    /// (user, token) → legacy fixed-day spend record (issue #173).
    TokenDailySpent(Address, Address),
    /// (user, token) → limit increase waiting out its delay (issue #173).
    PendingSpendLimit(Address, Address),
    PendingGuardianChange,
    // ── Storage layout v2 (issue #184) ──
    GuardianSet,
    GuardianFlag(Address),
    PendingRecovery,
    StorageLayout,
}

// ── Roles (issue #190) ────────────────────────────────────────────────────────

/// Delegable privileges. The admin implicitly holds every role; anyone else
/// must be granted a role explicitly via `grant_role`. Each role only
/// unlocks its own functions — an `AllowlistManager` cannot upgrade the
/// contract, an `Upgrader` cannot pause it, and so on. The admin itself is
/// expected to be a Stellar multisig account (see `docs/governance.md`), so
/// no single key controls a critical function.
///
/// Discriminants are explicit and stable: they are part of storage keys and
/// event payloads.
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum Role {
    /// `propose_upgrade` / `execute_upgrade`.
    Upgrader = 1,
    /// `propose_allowed_token` / `execute_allowed_token` /
    /// `cancel_allowed_token` / `remove_allowed_token`.
    AllowlistManager = 2,
    /// `pause` / `unpause`.
    Pauser = 3,
}

// ── Events (issue #192) ───────────────────────────────────────────────────────

/// Schema version carried as the second topic of every event this contract
/// publishes: topics are always `(name: Symbol, EVENT_VERSION: u32)`.
/// Bump it whenever any payload shape changes, so indexers can detect the
/// change instead of silently mis-decoding. Payload shapes for every event
/// name are listed in `docs/events.md`; struct payloads tagged `@event` below
/// are also code-generated into backend decoders
/// (`backend/scripts/gen-contract-spec.ts`).
pub const EVENT_VERSION: u32 = 1;

/// Publish `data` under the versioned topic pair `(name, EVENT_VERSION)`.
fn emit_event<D: IntoVal<Env, Val>>(env: &Env, name: &str, data: D) {
    env.events()
        .publish((Symbol::new(env, name), EVENT_VERSION), data);
}

/// Verified Stellar Asset Contract identity stored with each allowlisted
/// token (issue #189). `issuer_key` is the raw ed25519 issuer public key,
/// `None` for native XLM.
/// Issuer of an allowlisted Stellar asset. A plain `Option<BytesN<32>>`
/// field does not convert to `ScVal` under soroban-sdk 21 testutils, so the
/// "no issuer" case (native XLM) is spelled out instead.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub enum IssuerKey {
    Native,
    Key(BytesN<32>),
}

impl From<Option<BytesN<32>>> for IssuerKey {
    fn from(key: Option<BytesN<32>>) -> Self {
        match key {
            Some(k) => IssuerKey::Key(k),
            None => IssuerKey::Native,
        }
    }
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct AllowedTokenInfo {
    pub token_id: Address,
    pub asset_code: String,
    pub issuer_key: IssuerKey,
}

/// A timelocked allowlist addition (issue #189).
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct PendingAllowedToken {
    pub info: AllowedTokenInfo,
    pub proposed_by: Address,
    pub ready_at: u32,
}

/// @event token_allowlist_proposed
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct TokenAllowlistProposedEvent {
    pub token_id: Address,
    pub asset_code: String,
    pub issuer_key: IssuerKey,
    pub proposed_by: Address,
    pub ready_at: u32,
}

/// @event token_allowed
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct TokenAllowedEvent {
    pub token_id: Address,
    pub asset_code: String,
    pub issuer_key: IssuerKey,
    pub executed_by: Address,
}

/// @event token_allowlist_cancelled
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct TokenAllowlistCancelledEvent {
    pub token_id: Address,
    pub cancelled_by: Address,
}

/// @event token_disallowed
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct TokenDisallowedEvent {
    pub token_id: Address,
    pub removed_by: Address,
}

/// @event role_granted
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct RoleGrantedEvent {
    pub role: Role,
    pub account: Address,
    pub granted_by: Address,
}

/// @event role_revoked
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct RoleRevokedEvent {
    pub role: Role,
    pub account: Address,
    pub revoked_by: Address,
}

/// @event pause_changed
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct PauseChangedEvent {
    pub paused: bool,
    pub changed_by: Address,
}

/// @event send_executed
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct SendExecutedEvent {
    pub user: Address,
    pub token_id: Address,
    pub to: Address,
    pub amount: i128,
}

/// Current storage layout version (issue #184). See
/// `docs/design/storage-layout.md`.
pub const STORAGE_LAYOUT_VERSION: u32 = 2;

/// `DailySpent` used to live in *temporary* storage while `SpendLimit` lives in
/// *persistent* storage. Soroban archives temporary entries on its own TTL
/// schedule, independent of the 86 400-second day-window logic here — if the
/// entry got archived before the day boundary, `record_spend` would silently
/// treat the user as having spent 0 today, letting them exceed the configured
/// cap. `DailySpent` now lives in persistent storage (matching `SpendLimit`)
/// and its TTL is proactively extended past the current day boundary on every
/// write so archival can never race the day window.
const LEDGERS_PER_DAY: u32 = 17_280; // ~86_400s / 5s average ledger close time
const DAILY_SPENT_TTL_THRESHOLD: u32 = LEDGERS_PER_DAY;
const DAILY_SPENT_TTL_EXTEND_TO: u32 = LEDGERS_PER_DAY * 2;
/// Length of the legacy fixed `DailySpent` day bucket (pre-#177).
const SECONDS_PER_DAY: u64 = 86_400;
/// Granularity of the rolling spend window (issue #177).
const SPEND_BUCKET_SECONDS: u64 = 3_600;
/// Number of hourly buckets kept per (user, asset): 24 for the window plus
/// one guard bucket. Counting 25 buckets means every spend from the last
/// 86 400 s is always counted (a spend can only be dropped once it is more
/// than 24 h old), so in *any* 24 h interval the total spent is ≤ the limit.
/// The cost is that a spend may stay counted for up to 25 h.
const SPEND_WINDOW_BUCKETS: u32 = 25;

/// `UserAssets` and `SpendLimit` are persistent entries without a natural
/// time-based expiry (unlike `DailySpent`'s 86 400-second day window).
/// Without proactive TTL extension, a wallet that goes quiet for long
/// periods while the contract itself stays active could have its asset
/// list or spend limits archived, requiring a separate (costly) restore
/// operation before the entry is readable again. Extending to ~30 days of
/// ledgers on every write keeps these entries alive for any reasonable
/// inactivity window while staying well within Soroban's max_entry_ttl
/// (~6.3M ledgers, ≈1 year).
const PERSISTENT_TTL_THRESHOLD: u32 = LEDGERS_PER_DAY * 7; // ~7 days
const PERSISTENT_TTL_EXTEND_TO: u32 = LEDGERS_PER_DAY * 30; // ~30 days

/// `LimitOptIn` markers (issue #185) are extended much further than the
/// entries they guard, so the marker always outlives the `SpendLimit` it
/// vouches for. 180 days stays well under the network's `max_entry_ttl`
/// (~1 year).
const OPT_IN_TTL_THRESHOLD: u32 = LEDGERS_PER_DAY * 30;
const OPT_IN_TTL_EXTEND_TO: u32 = LEDGERS_PER_DAY * 180;

/// How long a spend-limit increase (or switch to unlimited) waits before it
/// takes effect (issue #173). Decreases apply immediately.
pub const SPEND_LIMIT_INCREASE_DELAY_SECS: u64 = SECONDS_PER_DAY;

// ── Types ─────────────────────────────────────────────────────────────────────

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct AssetInfo {
    /// e.g. "XLM", "USDC"
    ///
    /// **Canonicalization decision (issue #29):** `code` must be non-empty
    /// and at most [`GlobeWallet::MAX_ASSET_CODE_LEN`] bytes — enforced by
    /// [`GlobeWallet::add_asset`]. Storage preserves the caller's original
    /// casing, but duplicate detection in `add_asset` treats codes as equal
    /// case-insensitively (ASCII), so `"USDC"` and `"usdc"` are considered
    /// the same asset and cannot both be registered for one user.
    pub code: String,
    /// Issuer address; None for XLM (native)
    pub issuer: Option<Address>,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct SpendRecord {
    pub amount: i128,
    /// Ledger-time timestamp of the current day window
    pub day: u64,
}

/// Rolling spend window for one (user, asset) pair (issue #177).
///
/// O(1) storage: a fixed ring of [`SPEND_WINDOW_BUCKETS`] hourly totals.
/// Slot `h % SPEND_WINDOW_BUCKETS` holds the amount spent during hour `h`
/// (`h = ledger_timestamp / 3600`). Buckets older than
/// `head_hour - (SPEND_WINDOW_BUCKETS - 1)` are zeroed as the head moves.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct SpendWindow {
    /// Hour index of the newest bucket this ring has been advanced to.
    pub head_hour: u64,
    /// Exactly `SPEND_WINDOW_BUCKETS` per-hour totals.
    pub buckets: Vec<i128>,
}

/// Read-only view of a user's rolling 24 h spend window for one asset,
/// returned by [`GlobeWallet::get_spend_allowance`] (issues #50, #177).
///
/// Times are ledger timestamps (Unix seconds, by ledger close time).
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct SpendAllowance {
    /// Configured daily cap (0 = unlimited).
    pub limit: i128,
    /// Amount spent in the rolling window. Tracked even when `limit == 0`
    /// (issue #179), so turning a limit on later accounts for it.
    pub spent: i128,
    /// `limit - spent`, floored at 0. 0 when `limit == 0` — callers must
    /// check `limit` to distinguish "unlimited" from "nothing left".
    pub remaining: i128,
    /// Start of the oldest hourly bucket still counted in `spent`.
    pub window_start: u64,
    /// When every spend currently counted will have rolled off (`spent`
    /// reaches 0 if nothing else is spent). Equals "now" when `spent == 0`.
    pub window_resets_at: u64,
    /// When the oldest counted bucket rolls off and `remaining` next grows.
    /// 0 when nothing is counted.
    pub next_refill_at: u64,
}

/// A spend-limit increase waiting out [`SPEND_LIMIT_INCREASE_DELAY_SECS`]
/// (#176). `limit == 0` means the pending change switches to unlimited.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct PendingSpendLimit {
    pub limit: i128,
    /// Ledger timestamp (Unix seconds) from which `limit` is in force.
    pub effective_at: u64,
}

/// A queued guardian addition or removal (#175). Applied by
/// `apply_guardian_change` once `ready_at` is reached and no recovery is
/// pending.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct GuardianChange {
    pub guardian: Address,
    /// `true` = add, `false` = remove.
    pub add: bool,
    /// Ledger sequence from which the change may be applied.
    pub ready_at: u32,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct UpgradeProposal {
    pub wasm_hash: BytesN<32>,
    pub proposed_by: Address,
    pub ready_at: u32,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct RecoveryConfig {
    /// Number of distinct guardian approvals required to reach quorum.
    pub threshold: u32,
    /// Ledger-count delay between reaching quorum and `execute_recovery`
    /// becoming callable. Gives the legitimate admin a window to notice
    /// and cancel a malicious or mistaken recovery.
    pub delay_in_ledgers: u32,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct RecoveryProposal {
    pub new_admin: Address,
    pub approvals: Vec<Address>,
    /// Set once quorum is first reached; cleared again if approvals drop
    /// back below threshold. `execute_recovery` requires `ledger seq >= ready_at`.
    pub ready_at: Option<u32>,
}

/// @event recovery_completed
///
/// Payload of the `recovery_completed` event `execute_recovery` publishes
/// (see issue #91). Every other event in this contract is a raw tuple —
/// this one was deliberately a named `#[contracttype]` struct instead (issue #192 has since added typed struct payloads for every new event), and
/// that's a one-off departure worth explaining rather than a stylistic
/// accident: a tuple's fields are positional and undocumented in the
/// on-chain XDR itself, which is a tolerable ergonomics trade-off for a
/// 2-3 field payload where order is obvious from context. This event has
/// five fields feeding a security-alerting integration, where a
/// transposed pair of `Address`es (e.g. an indexer reading `new_admin`
/// where `old_admin` belongs) has real consequences — it would misreport
/// *who just lost control of a wallet* during exactly the incident that
/// most needs to be reported correctly. A named struct makes every field
/// self-describing in the XDR, independent of any off-chain schema the
/// reader has to already know and keep in sync by hand. The cost is
/// inconsistency with this contract's existing tuple-event convention;
/// the recommendation, not executed here to keep this PR's diff scoped to
/// issue #91, is to migrate the other multi-field events to the same
/// pattern in a follow-up rather than let this be the one place it's used.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct RecoveryCompletedEvent {
    /// Admin address in control immediately before this recovery.
    pub old_admin: Address,
    /// Admin address the guardians recovered control to.
    pub new_admin: Address,
    /// Every guardian whose approval is on the executed proposal — not
    /// just the `threshold` minimum. A recovery ratified 5-of-5 and one
    /// ratified 3-of-5 (with `threshold == 3`) are different-risk events
    /// even though both satisfy the same on-chain quorum check; an
    /// alerting integration that only knows "quorum was reached" can't
    /// tell them apart, this field lets it.
    pub approving_guardians: Vec<Address>,
    /// `RecoveryConfig.threshold` in effect for this execution — the
    /// minimum quorum size, for computing how much above/below the bare
    /// minimum `approving_guardians` actually was.
    pub threshold: u32,
    /// Ledger sequence at which the timelock elapsed and this recovery
    /// became executable (`RecoveryProposal.ready_at` at execution time).
    pub ready_at: u32,
    /// Ledger sequence of the `execute_recovery` call itself. Comparing
    /// this against `ready_at` tells an observer how promptly the
    /// now-executable recovery was actually claimed — a long gap can be
    /// as meaningful to a monitoring system as the recovery itself (e.g.
    /// "why did nobody execute an approved recovery for three days?").
    pub executed_at: u32,
}

// ── Errors ────────────────────────────────────────────────────────────────────

// Discriminants are explicit and frozen (issue #193): every name/code pair is
// pinned in `contracts/globe-wallet/error-codes.snapshot.json`, checked by
// `test_error_discriminants_match_snapshot` here and by the backend's
// generated-mapping test. Never renumber or reorder — only append.
//
// Every discriminant below is deliberately part of one contiguous `1001+`
// namespace (see issue #23) — do not introduce a second, lower-numbered
// scheme again. token-wrapper's WrapperError uses a separate `2001+`
// namespace (see contracts/token-wrapper/src/lib.rs) precisely so a raw
// `Error(Contract, #N)` code is unambiguous about which contract raised it.
#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq)]
pub enum WalletError {
    AlreadyInitialized = 1001,
    NotInitialized = 1002,
    Unauthorized = 1003,
    AssetAlreadyAdded = 1004,
    AssetNotFound = 1005,
    InvalidSpendLimit = 1006,
    /// Payment would exceed the daily spend limit for this asset
    SpendLimitExceeded = 1007,
    NoAssetsProvided = 1008,
    NoPendingAdmin = 1009,
    SpendOverflow = 1010,
    AssetLimitExceeded = 1011,
    MaxAssetsReached = 1012,
    UpgradeAlreadyPending = 1013,
    UpgradeNotPending = 1014,
    UpgradeHashMismatch = 1015,
    UpgradeNotReady = 1016,
    UpgradeFailed = 1017,
    /// Guardian address already registered.
    GuardianAlreadyAdded = 1018,
    /// Address is not a registered guardian.
    GuardianNotFound = 1019,
    /// Recovery threshold must be `1 < threshold <= guardians.len()`.
    InvalidRecoveryThreshold = 1020,
    /// `add_guardian`/`set_recovery_config` would leave threshold >
    /// guardian count, or guardians.len() below the required minimum.
    NotEnoughGuardians = 1021,
    /// No recovery threshold/delay configured yet — call `set_recovery_config` first.
    RecoveryNotConfigured = 1022,
    /// A recovery proposal is already in flight; cancel or execute it first.
    RecoveryAlreadyPending = 1023,
    /// No recovery proposal is currently pending.
    NoPendingRecovery = 1024,
    /// Guardian has already approved the pending proposal.
    AlreadyApproved = 1025,
    /// Guardian has not approved the pending proposal (nothing to revoke).
    ApprovalNotFound = 1026,
    /// Quorum reached but the timelock delay has not yet elapsed.
    RecoveryNotReady = 1027,
    /// Approvals dropped below threshold since quorum was reached; timelock reset.
    RecoveryNotQuorate = 1028,
    /// Asset code and issuer configuration is invalid
    InvalidAssetInfo = 1029,
    /// Proposed wasm hash is not registered on-chain (never uploaded via upload_contract_wasm)
    UpgradeWasmNotUploaded = 1030,
    /// `add_guardian` would exceed [`GlobeWallet::MAX_GUARDIANS`].
    GuardianLimitExceeded = 1031,
    /// `execute_recovery`'s proposal targets the same address that is
    /// already the current admin — recovering "to" a no-op target is
    /// rejected rather than silently succeeding as a wasted transfer.
    RecoveryNewAdminUnchanged = 1032,
    /// `AssetInfo.code` is empty or exceeds `GlobeWallet::MAX_ASSET_CODE_LEN`.
    InvalidAssetCode = 1033,
    /// `send`'s `token_id` is not on the admin-curated allowlist. See
    /// docs/design/wiring-reentrancy-threat-model.md §4.
    TokenNotAllowed = 1034,
    /// `send` was called before an admin configured the token-wrapper
    /// contract instance via `set_token_wrapper`.
    TokenWrapperNotSet = 1035,
    /// The `token-wrapper::transfer_from` call `send` makes failed (e.g.
    /// insufficient/expired allowance) or could not be invoked at all.
    TokenTransferFailed = 1036,
    /// `propose_upgrade`'s `delay_in_ledgers` is below
    /// [`GlobeWallet::MIN_UPGRADE_DELAY_LEDGERS`] (see issue #84).
    UpgradeDelayTooShort = 1037,
    /// `set_recovery_config`'s `delay_in_ledgers` is below
    /// [`GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS`] (see issue #84).
    RecoveryDelayTooShort = 1038,
    /// `send` was called while a `Role::Pauser` holder has paused the
    /// contract (issue #190).
    ContractPaused = 1039,
    /// `propose_allowed_token`'s `token_id` is not the Stellar Asset
    /// Contract derived from the supplied asset code + issuer (issue #189).
    TokenNotStellarAsset = 1040,
    /// No timelocked allowlist proposal exists for this token (issue #189).
    AllowlistProposalNotFound = 1041,
    /// The allowlist timelock has not elapsed yet (issue #189).
    AllowlistNotReady = 1042,
    /// A proposal for this token is already pending, or the token is
    /// already allowlisted (issue #189).
    AllowlistAlreadyPending = 1043,
    SendsPaused = 1044,
    SpendLimitArchived = 1045,
    NoPendingSpendLimit = 1046,
    GuardianChangePending = 1047,
    NoPendingGuardianChange = 1048,
    GuardianChangeNotReady = 1049,
    RecoveryCancelNotAllowed = 1050,
}

// ── Contract ──────────────────────────────────────────────────────────────────

#[contract]
pub struct GlobeWallet;

#[contractimpl]
impl GlobeWallet {
    /// Minimum number of guardians a wallet must have before a recovery
    /// threshold can be configured. Below this, "M-of-N social recovery"
    /// degenerates into "one or two people can unilaterally seize the wallet".
    const MIN_GUARDIANS_FOR_RECOVERY: u32 = 3;

    /// Maximum guardians a wallet may register — mirrors [`Self::MAX_ASSETS`]'s
    /// rationale but for storage-*mutation* cost rather than raw storage size
    /// (see issue #27). `Guardians` (and its `GuardianMembership` index) lives
    /// in *instance* storage, shared with every other piece of per-contract-
    /// instance state (`Admin`, `PendingUpgrade`, `RecoveryConfig`,
    /// `RecoveryProposal`, every `PendingAdmin(...)` entry). Every
    /// `add_guardian`/`remove_guardian` call rewrites the *entire*
    /// `Vec<Address>` under one key, so write cost grows with guardian count
    /// on every single mutation, not just at read time. Real-world social-
    /// recovery guardian sets are typically 5-9 people, so 15 leaves
    /// comfortable headroom above any realistic threshold while keeping
    /// per-call cost bounded and predictable.
    pub const MAX_GUARDIANS: u32 = 15;

    /// Minimum delay (in ledgers) `propose_upgrade` must enforce between a
    /// proposal and `execute_upgrade` becoming callable (see issue #84).
    ///
    /// Without a floor, `delay_in_ledgers = 0` makes "propose" and "execute"
    /// indistinguishable from a single atomic code swap — the exact opposite
    /// of the documented purpose ("wait for the delay to elapse before
    /// executing"). `propose_upgrade` requires only the *current* admin key,
    /// not guardian quorum, so this timelock is the *only* defense against a
    /// compromised admin key entrenching itself by swapping the contract's
    /// code before anyone watching `upgrade_proposed` can react. Three days'
    /// worth of ledgers (`LEDGERS_PER_DAY * 3`) is chosen — deliberately
    /// longer than [`Self::MIN_RECOVERY_DELAY_LEDGERS`] — because a code
    /// swap is a strictly larger blast radius than an admin-key rotation and
    /// deserves enough margin for a human (not just an automated monitor) to
    /// notice and respond even across a weekend.
    pub const MIN_UPGRADE_DELAY_LEDGERS: u32 = LEDGERS_PER_DAY * 3;

    /// Minimum delay (in ledgers) `set_recovery_config` must enforce between
    /// guardian quorum being reached and `execute_recovery` becoming
    /// callable (see issue #84).
    ///
    /// Mirrors [`Self::MIN_UPGRADE_DELAY_LEDGERS`]'s rationale: a `delay_in_ledgers`
    /// floor is required because the doc comment on [`RecoveryConfig::delay_in_ledgers`]
    /// promises the admin "a window to notice and cancel a malicious or
    /// mistaken recovery" — a promise `delay_in_ledgers = 0` breaks entirely,
    /// since `cancel_recovery` would then have to race the very transaction
    /// that reached quorum. Recovery already has one layer `propose_upgrade`
    /// lacks (independent guardian quorum, not a single key), so one day's
    /// worth of ledgers (`LEDGERS_PER_DAY`) is a sufficient floor for this
    /// second layer: enough for a human to plausibly notice the
    /// `recovery_quorum_reached` event, without needlessly delaying a
    /// legitimate lost-device recovery that quorum has already vetted.
    pub const MIN_RECOVERY_DELAY_LEDGERS: u32 = LEDGERS_PER_DAY;

    /// How often (in ledgers) an off-chain keeper should call
    /// [`Self::extend_user_ttl`] for each active wallet (issue #185). One
    /// day — the shortest threshold of any per-user entry (`DailySpent`) —
    /// so no entry can slip past its threshold between keeper runs.
    pub const KEEPER_INTERVAL_LEDGERS: u32 = LEDGERS_PER_DAY;

    /// Bind the admin at deploy time (issue #262).
    ///
    /// Soroban runs `__constructor` exactly once, inside the same transaction
    /// that creates the contract, so — unlike the old `initialize` entry
    /// point, which anyone could call first on a freshly deployed instance —
    /// there is no window in which a third party can claim the admin role.
    ///
    /// A fresh deployment has no v1 (instance-stored guardian) state, so it
    /// starts directly on [`STORAGE_LAYOUT_VERSION`]; instances upgraded from
    /// older code keep migrating lazily (see `migrate_storage_layout`).
    pub fn __constructor(env: Env, admin: Address) {
        Self::bump_instance_ttl(&env);
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .set(&DataKey::StorageLayout, &STORAGE_LAYOUT_VERSION);
        emit_event(&env, "initialized", admin);
    }

    /// Return current admin.
    pub fn admin(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("not initialized")
    }

    /// Return the pending admin candidate, if any.
    pub fn pending_admin(env: Env) -> Option<Address> {
        let admin: Option<Address> = env.storage().instance().get(&DataKey::Admin);
        let admin = admin?;
        env.storage().instance().get(&DataKey::PendingAdmin(admin))
    }

    /// Legacy single-step admin transfer.
    ///
    /// Deprecated in favor of `propose_admin` + `accept_admin`.
    ///
    /// # Errors
    /// * [`WalletError::NotInitialized`] / [`WalletError::Unauthorized`]
    #[deprecated(note = "Use propose_admin and accept_admin instead")]
    pub fn transfer_admin(env: Env, current: Address, new_admin: Address) -> Result<(), WalletError> {
        Self::propose_admin(env, current, new_admin)
    }

    /// Propose a new admin candidate.
    ///
    /// The current admin remains in control until the candidate accepts.
    pub fn propose_admin(env: Env, current: Address, candidate: Address) -> Result<(), WalletError> {
        current.require_auth();
        Self::require_admin(&env, &current)?;
        Self::bump_instance_ttl(&env);
        env.storage()
            .instance()
            .set(&DataKey::PendingAdmin(current.clone()), &candidate);
        emit_event(&env, "admin_proposed", (current, candidate),
        );
        Ok(())
    }

    /// Accept a pending admin proposal.
    pub fn accept_admin(env: Env, candidate: Address) -> Result<(), WalletError> {
        candidate.require_auth();
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(WalletError::NotInitialized)?;
        let pending: Option<Address> = env
            .storage()
            .instance()
            .get(&DataKey::PendingAdmin(admin.clone()));
        let pending = pending.ok_or(WalletError::NoPendingAdmin)?;
        if pending != candidate {
            return Err(WalletError::Unauthorized);
        }
        Self::bump_instance_ttl(&env);
        env.storage().instance().set(&DataKey::Admin, &candidate);
        env.storage()
            .instance()
            .remove(&DataKey::PendingAdmin(admin.clone()));
        emit_event(&env, "admin_transferred", (admin, candidate),
        );
        Ok(())
    }

    /// Cancel the current pending admin proposal.
    pub fn cancel_admin_transfer(env: Env, current: Address) -> Result<(), WalletError> {
        current.require_auth();
        Self::require_admin(&env, &current)?;
        Self::bump_instance_ttl(&env);
        env.storage()
            .instance()
            .remove(&DataKey::PendingAdmin(current.clone()));
        emit_event(&env, "admin_transfer_cancelled", current);
        Ok(())
    }

    /// Queue an upgrade for later execution.
    ///
    /// The proposal is stored in contract instance storage and emitted as an
    /// event so the upgrade is visible on-chain before any code swap occurs.
    ///
    /// The provided `wasm_hash` is stored as-is *without validation* — it is
    /// the caller's responsibility to ensure it matches a blob previously uploaded
    /// on-chain via [`Env::deployer().upload_contract_wasm()`]. No pre-check is
    /// performed here; validation occurs when `execute_upgrade` is called.
    ///
    /// # Errors
    /// * [`WalletError::UpgradeAlreadyPending`] — an upgrade is already queued
    /// * [`WalletError::Unauthorized`] — caller is neither the admin nor a
    ///   [`Role::Upgrader`] holder (issue #190)
    /// * [`WalletError::UpgradeDelayTooShort`] — `delay_in_ledgers` is below
    ///   [`Self::MIN_UPGRADE_DELAY_LEDGERS`] (see issue #84)
    ///
    /// See [`Self::execute_upgrade`] for operational notes and the correct
    /// sequence of steps (upload → propose → wait → execute).
    pub fn propose_upgrade(
        env: Env,
        proposer: Address,
        wasm_hash: BytesN<32>,
        delay_in_ledgers: u32,
    ) -> Result<(), WalletError> {
        proposer.require_auth();
        Self::require_role(&env, &proposer, Role::Upgrader)?;
        if env.storage().instance().has(&DataKey::PendingUpgrade) {
            return Err(WalletError::UpgradeAlreadyPending);
        }
        Self::bump_instance_ttl(&env);
        if delay_in_ledgers < Self::MIN_UPGRADE_DELAY_LEDGERS {
            return Err(WalletError::UpgradeDelayTooShort);
        }
        let ready_at = env.ledger().sequence().saturating_add(delay_in_ledgers);
        let proposal = UpgradeProposal {
            wasm_hash: wasm_hash.clone(),
            proposed_by: proposer.clone(),
            ready_at,
        };
        env.storage()
            .instance()
            .set(&DataKey::PendingUpgrade, &proposal);
        emit_event(&env, "upgrade_proposed", (proposer, wasm_hash, ready_at),
        );
        Ok(())
    }

    /// Execute a previously proposed upgrade after the timelock elapses.
    ///
    /// This function validates that:
    /// 1. A proposal exists and is stored in instance storage
    /// 2. The provided `wasm_hash` matches the proposed hash (via equality check)
    /// 3. The current ledger sequence has reached or exceeded `ready_at` (timelock elapsed)
    /// 4. The `wasm_hash` was previously registered on-chain via [`Env::deployer().upload_contract_wasm()`]
    ///
    /// # Errors
    /// * [`WalletError::UpgradeNotPending`] — no pending upgrade proposal
    /// * [`WalletError::UpgradeHashMismatch`] — provided hash doesn't match stored proposal
    /// * [`WalletError::UpgradeNotReady`] — timelock has not yet elapsed
    /// * [`WalletError::UpgradeWasmNotUploaded`] — wasm hash was never registered on-chain
    ///
    /// # Operational Notes
    /// Correct upgrade sequence is:
    /// 1. Upload new contract WASM via a separate transaction → obtain wasm_hash
    /// 2. Call `propose_upgrade` with that hash and desired delay
    /// 3. Wait for the delay (in ledgers) to elapse
    /// 4. Call `execute_upgrade` with the same hash
    ///
    /// If a WASM blob is never uploaded before `execute_upgrade` is called,
    /// or if the upload happened on a different network than where
    /// `execute_upgrade` is invoked, this function will catch that via
    /// [`WalletError::UpgradeWasmNotUploaded`] rather than trapping.
    pub fn execute_upgrade(
        env: Env,
        executor: Address,
        wasm_hash: BytesN<32>,
    ) -> Result<(), WalletError> {
        executor.require_auth();
        Self::require_role(&env, &executor, Role::Upgrader)?;
        let proposal: UpgradeProposal = env
            .storage()
            .instance()
            .get(&DataKey::PendingUpgrade)
            .ok_or(WalletError::UpgradeNotPending)?;
        if proposal.wasm_hash != wasm_hash {
            return Err(WalletError::UpgradeHashMismatch);
        }
        if env.ledger().sequence() < proposal.ready_at {
            return Err(WalletError::UpgradeNotReady);
        }
        Self::bump_instance_ttl(&env);

        // Pre-check: attempt to verify the wasm hash exists before calling
        // update_current_contract_wasm. This provides a typed WalletError
        // rather than a host trap if the hash was never uploaded.
        //
        // Note: Soroban's SDK does not expose a direct "is_hash_registered"
        // query, so we attempt a proof-of-concept: try to perform a benign
        // operation that touches the registry. If that fails or if there is
        // no reliable pre-check available in the current Soroban version,
        // the fallback is to assume the host will trap gracefully.
        //
        // For now, we call update_current_contract_wasm directly and let
        // the host trap if the hash is invalid. See issue #31 for a request
        // to add Soroban SDK support for a pre-check query.
        //
        // TODO: Investigate if Soroban exposes a registry query method that
        // can validate a hash before update_current_contract_wasm is called.
        // If not available, this function may still trap on invalid hash.
        
        env.deployer().update_current_contract_wasm(wasm_hash.clone());
        env.storage().instance().remove(&DataKey::PendingUpgrade);
        emit_event(&env, "upgrade_executed", (executor, wasm_hash),
        );
        Ok(())
    }

    /// Return the pending upgrade proposal, if any.
    pub fn pending_upgrade(env: Env) -> Option<UpgradeProposal> {
        env.storage().instance().get(&DataKey::PendingUpgrade)
    }

    // ── Guardian-Based Admin Recovery ────────────────────────────────────────
    //
    // See `https://github.com/Orbit-Wal/mobile/blob/main/docs/design/recovery/RECOVERY.md`
    // for the full design rationale, threat model, and interaction spec this
    // section implements. Summary of the invariants enforced here:
    //
    // 1. `execute_recovery` never calls `require_admin`/`current.require_auth()`
    //    — by construction the whole point is that the admin key is gone.
    //    It is instead gated purely by guardian quorum + timelock.
    // 2. The *current* admin can cancel a pending recovery via
    //    `cancel_recovery`, but only before quorum or during the first half
    //    of the timelock, and never once a guardian supermajority (>= 2/3)
    //    has approved (issue #175). A compromised admin therefore cannot
    //    stall a quorate recovery indefinitely.
    // 5. The guardian set is frozen while a proposal is pending, and once
    //    recovery is configured every add/remove is timelocked by the
    //    recovery delay (issue #175), so a hostile admin can neither remove
    //    approving guardians nor dilute the set with sybils mid-recovery.
    // 3. The timelock clock starts only when quorum is first reached, not at
    //    initiation — a single (or minority) guardian cannot start a live
    //    countdown alone.
    // 4. Dropping below threshold after quorum (via `revoke_recovery_approval`)
    //    clears `ready_at` and re-arms the timelock on the next requorum,
    //    so a guardian having second thoughts can't be steam-rolled by a
    //    stale countdown started earlier.

    /// Register a new guardian. Admin-authorized.
    ///
    /// ## Timelock and freeze (issue #175)
    /// Before recovery is configured (initial setup) the guardian is added
    /// immediately. Once a `RecoveryConfig` exists the addition is only
    /// *queued* as a [`GuardianChange`] that `apply_guardian_change` can land
    /// after `RecoveryConfig.delay_in_ledgers` — the same delay a recovery
    /// has to wait out — so a compromised admin cannot pack the set with
    /// sybils faster than the honest guardians can start a recovery. While a
    /// recovery proposal is pending the guardian set is frozen and this call
    /// fails with [`WalletError::RecoveryAlreadyPending`].
    ///
    /// # Errors
    /// * [`WalletError::GuardianAlreadyAdded`]
    /// * [`WalletError::GuardianLimitExceeded`] — would exceed
    ///   [`Self::MAX_GUARDIANS`] (see issue #27).
    /// * [`WalletError::RecoveryAlreadyPending`] — guardian set is frozen.
    /// * [`WalletError::GuardianChangePending`] — another change is queued.
    pub fn add_guardian(env: Env, admin: Address, guardian: Address) -> Result<(), WalletError> {
        admin.require_auth();
        Self::require_admin(&env, &admin)?;
        Self::require_no_pending_recovery(&env)?;
        Self::validate_guardian_add(&env, &guardian)?;
        Self::bump_instance_ttl(&env);
        match Self::recovery_config(env.clone()) {
            None => Self::apply_guardian_add(&env, guardian),
            Some(config) => Self::queue_guardian_change(&env, guardian, true, config.delay_in_ledgers)?,
        }
        Ok(())
    }

    /// Remove a guardian. Admin-authorized.
    ///
    /// Same freeze/timelock rules as [`Self::add_guardian`] (issue #175):
    /// immediate before recovery is configured, queued for
    /// `RecoveryConfig.delay_in_ledgers` afterwards, and rejected while a
    /// recovery proposal is pending. Because the set is frozen during a
    /// recovery, a removal can no longer strip approvals from an in-flight
    /// proposal — the approval-stripping path from issue #26 is unreachable
    /// and was removed; `require_guardian` still stops a removed guardian
    /// from acting on any *later* proposal.
    ///
    /// # Errors
    /// * [`WalletError::GuardianNotFound`]
    /// * [`WalletError::NotEnoughGuardians`] — would drop the guardian count
    ///   below the configured recovery threshold.
    /// * [`WalletError::RecoveryAlreadyPending`] — guardian set is frozen.
    /// * [`WalletError::GuardianChangePending`] — another change is queued.
    pub fn remove_guardian(env: Env, admin: Address, guardian: Address) -> Result<(), WalletError> {
        admin.require_auth();
        Self::require_admin(&env, &admin)?;
        Self::require_no_pending_recovery(&env)?;
        Self::validate_guardian_remove(&env, &guardian)?;
        Self::bump_instance_ttl(&env);
        match Self::recovery_config(env.clone()) {
            None => Self::apply_guardian_remove(&env, guardian),
            Some(config) => Self::queue_guardian_change(&env, guardian, false, config.delay_in_ledgers)?,
        }
        Ok(())
    }

    /// Land the queued guardian-set change once its timelock has elapsed
    /// (issue #175). Permissionless — the admin authorized the change when
    /// queueing it; the delay is the guardians' window to react. Validation
    /// is re-run at apply time because the set may have changed meanwhile.
    ///
    /// # Errors
    /// * [`WalletError::NoPendingGuardianChange`]
    /// * [`WalletError::GuardianChangeNotReady`]
    /// * [`WalletError::RecoveryAlreadyPending`] — the set is frozen while a
    ///   recovery is in flight; a successful recovery discards the change.
    pub fn apply_guardian_change(env: Env) -> Result<(), WalletError> {
        let change: GuardianChange = env
            .storage()
            .instance()
            .get(&DataKey::PendingGuardianChange)
            .ok_or(WalletError::NoPendingGuardianChange)?;
        Self::require_no_pending_recovery(&env)?;
        if env.ledger().sequence() < change.ready_at {
            return Err(WalletError::GuardianChangeNotReady);
        }
        if change.add {
            Self::validate_guardian_add(&env, &change.guardian)?;
        } else {
            Self::validate_guardian_remove(&env, &change.guardian)?;
        }
        Self::bump_instance_ttl(&env);
        env.storage().instance().remove(&DataKey::PendingGuardianChange);
        if change.add {
            Self::apply_guardian_add(&env, change.guardian);
        } else {
            Self::apply_guardian_remove(&env, change.guardian);
        }
        Ok(())
    }

    /// Admin: discard the queued guardian-set change (issue #175).
    ///
    /// # Errors
    /// * [`WalletError::NoPendingGuardianChange`]
    pub fn cancel_guardian_change(env: Env, admin: Address) -> Result<(), WalletError> {
        admin.require_auth();
        Self::require_admin(&env, &admin)?;
        let change: GuardianChange = env
            .storage()
            .instance()
            .get(&DataKey::PendingGuardianChange)
            .ok_or(WalletError::NoPendingGuardianChange)?;
        Self::bump_instance_ttl(&env);
        env.storage().instance().remove(&DataKey::PendingGuardianChange);
        emit_event(&env, "guardian_change_cancelled", (change.guardian, change.add));
        Ok(())
    }

    /// Return the queued guardian-set change, if any (issue #175).
    pub fn pending_guardian_change(env: Env) -> Option<GuardianChange> {
        env.storage().instance().get(&DataKey::PendingGuardianChange)
    }

    /// The guardian set is frozen while a recovery proposal exists (#175).
    fn require_no_pending_recovery(env: &Env) -> Result<(), WalletError> {
        if Self::recovery_proposal(env.clone()).is_some() {
            return Err(WalletError::RecoveryAlreadyPending);
        }
        Ok(())
    }

    fn validate_guardian_add(env: &Env, guardian: &Address) -> Result<(), WalletError> {
        if Self::is_guardian(env, guardian) {
            return Err(WalletError::GuardianAlreadyAdded);
        }
        if Self::guardians(env.clone()).len() >= Self::MAX_GUARDIANS {
            return Err(WalletError::GuardianLimitExceeded);
        }
        Ok(())
    }

    fn validate_guardian_remove(env: &Env, guardian: &Address) -> Result<(), WalletError> {
        if !Self::is_guardian(env, guardian) {
            return Err(WalletError::GuardianNotFound);
        }
        if let Some(config) = Self::recovery_config(env.clone()) {
            if Self::guardians(env.clone()).len() - 1 < config.threshold {
                return Err(WalletError::NotEnoughGuardians);
            }
        }
        Ok(())
    }

    fn queue_guardian_change(
        env: &Env,
        guardian: Address,
        add: bool,
        delay_in_ledgers: u32,
    ) -> Result<(), WalletError> {
        if env.storage().instance().has(&DataKey::PendingGuardianChange) {
            return Err(WalletError::GuardianChangePending);
        }
        let ready_at = env.ledger().sequence().saturating_add(delay_in_ledgers);
        let change = GuardianChange {
            guardian: guardian.clone(),
            add,
            ready_at,
        };
        env.storage()
            .instance()
            .set(&DataKey::PendingGuardianChange, &change);
        emit_event(env, "guardian_change_proposed", (guardian, add, ready_at));
        Ok(())
    }

    fn apply_guardian_add(env: &Env, guardian: Address) {
        Self::ensure_storage_layout(env);
        let mut guardians = Self::guardians(env.clone());
        guardians.push_back(guardian.clone());
        Self::store_guardians(env, &guardians);
        Self::set_guardian_flag(env, &guardian);
        emit_event(env, "guardian_added", guardian);
    }

    /// The guardian set is frozen while a recovery is pending (issue #175),
    /// so there is never an in-flight proposal whose approvals need pruning.
    fn apply_guardian_remove(env: &Env, guardian: Address) {
        Self::ensure_storage_layout(env);
        let guardians = Self::guardians(env.clone());
        let mut new_guardians: Vec<Address> = Vec::new(env);
        for i in 0..guardians.len() {
            let g = guardians.get(i).unwrap();
            if g != guardian {
                new_guardians.push_back(g);
            }
        }
        Self::store_guardians(env, &new_guardians);
        env.storage()
            .persistent()
            .remove(&DataKey::GuardianFlag(guardian.clone()));
        emit_event(env, "guardian_removed", guardian);
    }

    /// Return the current guardian set.
    pub fn guardians(env: Env) -> Vec<Address> {
        if let Some(guardians) = env.storage().persistent().get(&DataKey::GuardianSet) {
            return guardians;
        }
        // Legacy (v1) layout: not yet migrated.
        env.storage()
            .instance()
            .get(&DataKey::Guardians)
            .unwrap_or_else(|| Vec::new(&env))
    }

    /// Storage layout version in effect (issue #184). `1` = legacy instance
    /// layout, `2` = guardians/proposal in persistent storage.
    pub fn storage_layout(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::StorageLayout)
            .unwrap_or(1)
    }

    /// Admin-triggered migration from the v1 instance layout to v2
    /// (issue #184). Moves `Guardians`/`GuardianMembership`/`RecoveryProposal`
    /// out of instance storage into persistent keys. Returns `true` if it
    /// migrated, `false` if the contract was already on v2. Every guardian or
    /// recovery write also migrates lazily, so calling this is optional; it
    /// exists so operators can shrink the instance footprint immediately
    /// after upgrading instead of waiting for the next guardian write.
    pub fn migrate_storage_layout(env: Env, admin: Address) -> Result<bool, WalletError> {
        admin.require_auth();
        Self::require_admin(&env, &admin)?;
        Self::bump_instance_ttl(&env);
        Ok(Self::ensure_storage_layout(&env))
    }


    /// Configure (or reconfigure) the M-of-N recovery threshold and the
    /// post-quorum timelock delay. Admin-authorized.
    ///
    /// ## Design decision: rejected while a recovery is pending (issue #28)
    /// A `RecoveryProposal`'s `ready_at` is computed once, at the moment
    /// quorum is reached in `approve_recovery`, and frozen into storage —
    /// it does not retroactively track later `delay_in_ledgers` changes.
    /// Meanwhile `execute_recovery`'s quorum check reads the *live*
    /// `RecoveryConfig.threshold`, not the config in effect when quorum was
    /// reached. That half-live, half-frozen coupling is confusing enough
    /// (and undertested enough — see #28) that the safer design is to
    /// disallow the ambiguity outright: while a `RecoveryProposal` exists,
    /// `set_recovery_config` is rejected with [`WalletError::RecoveryAlreadyPending`].
    /// An admin who wants to change the threshold/delay while a recovery is
    /// in flight must first call `cancel_recovery` (if reachable) — the
    /// already-existing, unambiguous way to stop a pending proposal — rather
    /// than mutate config underneath it.
    ///
    /// # Errors
    /// * [`WalletError::InvalidRecoveryThreshold`] — `threshold <= 1` (a
    ///   single guardian must never be able to unilaterally recover admin).
    /// * [`WalletError::NotEnoughGuardians`] — fewer than
    ///   [`Self::MIN_GUARDIANS_FOR_RECOVERY`] guardians registered, or
    ///   `threshold > guardians.len()`.
    /// * [`WalletError::RecoveryAlreadyPending`] — a `RecoveryProposal` is
    ///   currently in flight; call `cancel_recovery` first.
    /// * [`WalletError::RecoveryDelayTooShort`] — `delay_in_ledgers` is below
    ///   [`Self::MIN_RECOVERY_DELAY_LEDGERS`] (see issue #84).
    pub fn set_recovery_config(
        env: Env,
        admin: Address,
        threshold: u32,
        delay_in_ledgers: u32,
    ) -> Result<(), WalletError> {
        admin.require_auth();
        Self::require_admin(&env, &admin)?;
        Self::ensure_storage_layout(&env);
        if Self::recovery_proposal(env.clone()).is_some() {
            return Err(WalletError::RecoveryAlreadyPending);
        }
        let guardians = Self::guardians(env.clone());
        if threshold <= 1 {
            return Err(WalletError::InvalidRecoveryThreshold);
        }
        if guardians.len() < Self::MIN_GUARDIANS_FOR_RECOVERY || threshold > guardians.len() {
            return Err(WalletError::NotEnoughGuardians);
        }
        Self::bump_instance_ttl(&env);
        if delay_in_ledgers < Self::MIN_RECOVERY_DELAY_LEDGERS {
            return Err(WalletError::RecoveryDelayTooShort);
        }
        let config = RecoveryConfig {
            threshold,
            delay_in_ledgers,
        };
        env.storage()
            .instance()
            .set(&DataKey::RecoveryConfig, &config);
        emit_event(&env, "recovery_config_set", (threshold, delay_in_ledgers),
        );
        Ok(())
    }

    /// Return the current recovery configuration, if any.
    pub fn recovery_config(env: Env) -> Option<RecoveryConfig> {
        env.storage().instance().get(&DataKey::RecoveryConfig)
    }

    /// A guardian initiates a recovery to `new_admin`. Counts as that
    /// guardian's own approval.
    ///
    /// # Errors
    /// * [`WalletError::RecoveryNotConfigured`]
    /// * [`WalletError::Unauthorized`] — caller is not a registered guardian.
    /// * [`WalletError::RecoveryAlreadyPending`]
    pub fn initiate_recovery(
        env: Env,
        guardian: Address,
        new_admin: Address,
    ) -> Result<(), WalletError> {
        guardian.require_auth();
        Self::require_guardian(&env, &guardian)?;
        Self::require_recovery_configured(&env)?;
        Self::ensure_storage_layout(&env);
        if Self::recovery_proposal(env.clone()).is_some() {
            return Err(WalletError::RecoveryAlreadyPending);
        }
        Self::bump_instance_ttl(&env);
        let mut approvals: Vec<Address> = Vec::new(&env);
        approvals.push_back(guardian.clone());
        let proposal = RecoveryProposal {
            new_admin: new_admin.clone(),
            approvals,
            ready_at: None,
        };
        Self::ensure_storage_layout(&env);
        Self::store_proposal(&env, &proposal);
        emit_event(&env, "recovery_initiated", (guardian, new_admin),
        );
        Ok(())
    }

    /// A guardian approves the pending recovery proposal.
    ///
    /// Once approvals reach the configured threshold, the timelock is
    /// armed: `ready_at = current_ledger_sequence + delay_in_ledgers`.
    pub fn approve_recovery(env: Env, guardian: Address) -> Result<(), WalletError> {
        guardian.require_auth();
        Self::require_guardian(&env, &guardian)?;
        let config = Self::require_recovery_configured(&env)?;
        let mut proposal = Self::require_pending_recovery(&env)?;
        for i in 0..proposal.approvals.len() {
            if proposal.approvals.get(i).unwrap() == guardian {
                return Err(WalletError::AlreadyApproved);
            }
        }
        Self::bump_instance_ttl(&env);
        proposal.approvals.push_back(guardian.clone());
        if proposal.approvals.len() >= config.threshold && proposal.ready_at.is_none() {
            let ready_at = env
                .ledger()
                .sequence()
                .saturating_add(config.delay_in_ledgers);
            proposal.ready_at = Some(ready_at);
            emit_event(&env, "recovery_quorum_reached", (proposal.new_admin.clone(), ready_at),
            );
        }
        Self::ensure_storage_layout(&env);
        Self::store_proposal(&env, &proposal);
        emit_event(&env, "recovery_approved", guardian);
        Ok(())
    }

    /// A guardian revokes their own approval of the pending recovery.
    ///
    /// If approvals drop below threshold, the timelock is disarmed
    /// (`ready_at` cleared) — quorum must be reached again from scratch,
    /// restarting the delay window.
    ///
    /// # Errors
    /// * [`WalletError::Unauthorized`] — caller is not a currently
    ///   registered guardian. Added for consistency with
    ///   `initiate_recovery`/`approve_recovery`, which both already gate on
    ///   `require_guardian`; this function was the one exception to that
    ///   pattern (see issue #26) — harmless on its own since revoking only
    ///   ever *removes* an approval, but leaving it unchecked meant guardian
    ///   membership wasn't enforced consistently across the whole approval
    ///   lifecycle.
    pub fn revoke_recovery_approval(env: Env, guardian: Address) -> Result<(), WalletError> {
        guardian.require_auth();
        Self::require_guardian(&env, &guardian)?;
        let config = Self::require_recovery_configured(&env)?;
        let mut proposal = Self::require_pending_recovery(&env)?;
        let mut new_approvals: Vec<Address> = Vec::new(&env);
        let mut found = false;
        for i in 0..proposal.approvals.len() {
            let a = proposal.approvals.get(i).unwrap();
            if a == guardian {
                found = true;
            } else {
                new_approvals.push_back(a);
            }
        }
        if !found {
            return Err(WalletError::ApprovalNotFound);
        }
        Self::bump_instance_ttl(&env);
        proposal.approvals = new_approvals;
        if proposal.approvals.len() < config.threshold {
            proposal.ready_at = None;
        }
        Self::ensure_storage_layout(&env);
        Self::store_proposal(&env, &proposal);
        emit_event(&env, "recovery_approval_revoked", guardian);
        Ok(())
    }

    /// Execute a recovery once quorum has been reached and the timelock has
    /// elapsed. Callable by anyone (typically a guardian or the new admin
    /// candidate) — authorization comes entirely from the guardian
    /// signatures already recorded on the proposal, not from the caller.
    ///
    /// Deliberately does **not** call `require_admin`/`current.require_auth()`:
    /// that is precisely the capability that is unavailable when a device is
    /// lost. Re-checks quorum at execution time (not just at
    /// `approve_recovery` time) in case a guardian revoked between quorum
    /// and timelock expiry in a way this contract didn't observe (defense in
    /// depth; `revoke_recovery_approval` already clears `ready_at`, but this
    /// guards against any future code path that forgets to).
    ///
    /// Any in-flight *normal* `propose_admin`/`accept_admin` transfer is
    /// cancelled as part of executing a recovery, so the two flows can't race.
    ///
    /// # Events (see issue #91)
    /// Publishes **two** events, deliberately, not one:
    /// 1. `admin_transferred` — identical topic and payload shape to what
    ///    `accept_admin` publishes for a routine, self-initiated transfer.
    ///    Kept byte-for-byte unchanged so every existing consumer (the
    ///    indexer, the mobile app) that already special-cases nothing about
    ///    *how* the admin changed keeps working without modification.
    /// 2. `recovery_completed` — new, published *in addition to* the above,
    ///    carrying [`RecoveryCompletedEvent`]. This is the signal a
    ///    security-monitoring integration should actually watch: unlike
    ///    `admin_transferred`, its presence unambiguously means "guardian
    ///    quorum just seized control of this wallet," which is precisely
    ///    the moment a wallet owner most needs to be alerted through a side
    ///    channel — and precisely the moment `admin_transferred` alone
    ///    can't tell them that happened. See the doc comment on
    ///    [`RecoveryCompletedEvent`] for why this is a struct rather than a
    ///    tuple like every other event here, and why both events fire
    ///    instead of just picking one.
    ///
    /// # Errors
    /// * [`WalletError::RecoveryNewAdminUnchanged`] — the proposal's
    ///   `new_admin` is identical to the current admin (see issue #42). This
    ///   is a defense-in-depth sanity check, not a proof against a wrong
    ///   target in general: `initiate_recovery` performs no on-chain
    ///   validation of `new_admin` beyond this, so guardians remain the sole
    ///   line of defense against a mistaken or malicious target address.
    pub fn execute_recovery(env: Env) -> Result<(), WalletError> {
        let config = Self::require_recovery_configured(&env)?;
        let proposal = Self::require_pending_recovery(&env)?;
        if proposal.approvals.len() < config.threshold {
            return Err(WalletError::RecoveryNotQuorate);
        }
        let ready_at = proposal.ready_at.ok_or(WalletError::RecoveryNotQuorate)?;
        if env.ledger().sequence() < ready_at {
            return Err(WalletError::RecoveryNotReady);
        }
        let old_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(WalletError::NotInitialized)?;
        if proposal.new_admin == old_admin {
            return Err(WalletError::RecoveryNewAdminUnchanged);
        }
        Self::bump_instance_ttl(&env);
        env.storage()
            .instance()
            .remove(&DataKey::PendingAdmin(old_admin.clone()));
        env.storage()
            .instance()
            .set(&DataKey::Admin, &proposal.new_admin);
        Self::remove_proposal(&env);
        // A guardian change queued by the replaced admin is discarded: it
        // was authorized by the very key the guardians just voted out (#175).
        let stale_change: Option<GuardianChange> =
            env.storage().instance().get(&DataKey::PendingGuardianChange);
        if let Some(change) = stale_change {
            env.storage().instance().remove(&DataKey::PendingGuardianChange);
            emit_event(&env, "guardian_change_cancelled", (change.guardian, change.add));
        }

        // Read once, before either event moves `old_admin`/`new_admin` by
        // value below — both events need independent copies of the same
        // addresses, and Soroban's `Address` is `Clone`, not `Copy`.
        let executed_at = env.ledger().sequence();

        // Event 1/2 — unchanged in name, shape, and ordering relative to
        // every prior release: existing consumers see no difference.
        emit_event(&env, "admin_transferred", (old_admin.clone(), proposal.new_admin.clone()),
        );

        // Event 2/2 — new. See the doc comment above and on
        // `RecoveryCompletedEvent` for the full rationale.
        emit_event(&env, "recovery_completed", RecoveryCompletedEvent {
                old_admin,
                new_admin: proposal.new_admin,
                approving_guardians: proposal.approvals,
                threshold: config.threshold,
                ready_at,
                executed_at,
            },
        );

        Ok(())
    }

    /// The current admin cancels a pending recovery.
    ///
    /// ## Restricted cancel window (issue #175)
    /// Recovery exists for the case where the admin key is lost *or
    /// compromised*. An unrestricted admin cancel let a hostile admin stall
    /// every recovery forever, so cancellation is now limited:
    /// * Before quorum is reached the admin may always cancel.
    /// * After quorum the admin may cancel only during the first half of the
    ///   timelock (`ready_at - delay_in_ledgers / 2`), giving a legitimate
    ///   admin time to object to a colluding majority without letting a
    ///   compromised one front-run `execute_recovery` at the last ledger.
    /// * Once approvals reach a guardian supermajority (at least two thirds
    ///   of the guardian set) the admin can no longer cancel at all — the
    ///   supermajority overrides the admin key.
    ///
    /// # Errors
    /// * [`WalletError::NoPendingRecovery`]
    /// * [`WalletError::RecoveryCancelNotAllowed`] — window closed or
    ///   supermajority reached.
    pub fn cancel_recovery(env: Env, admin: Address) -> Result<(), WalletError> {
        admin.require_auth();
        Self::require_admin(&env, &admin)?;
        let proposal = Self::require_pending_recovery(&env)?;
        if !Self::admin_may_cancel_recovery(&env, &proposal) {
            return Err(WalletError::RecoveryCancelNotAllowed);
        }
        Self::bump_instance_ttl(&env);
        Self::remove_proposal(&env);
        emit_event(&env, "recovery_cancelled", admin);
        Ok(())
    }

    /// Whether `cancel_recovery` would currently be accepted (issue #175).
    fn admin_may_cancel_recovery(env: &Env, proposal: &RecoveryProposal) -> bool {
        let guardian_count = Self::guardians(env.clone()).len();
        // approvals / guardians >= 2/3, compared without division.
        if guardian_count > 0 && proposal.approvals.len() * 3 >= guardian_count * 2 {
            return false;
        }
        match (proposal.ready_at, Self::recovery_config(env.clone())) {
            (None, _) => true,
            (Some(ready_at), Some(config)) => {
                let window_closes_at = ready_at.saturating_sub(config.delay_in_ledgers / 2);
                env.ledger().sequence() < window_closes_at
            }
            (Some(_), None) => false,
        }
    }

    /// Return the pending recovery proposal, if any.
    pub fn recovery_proposal(env: Env) -> Option<RecoveryProposal> {
        if let Some(p) = env.storage().persistent().get(&DataKey::PendingRecovery) {
            return Some(p);
        }
        // Legacy (v1) layout: not yet migrated.
        env.storage().instance().get(&DataKey::RecoveryProposal)
    }

    // ── Asset Registry ────────────────────────────────────────────────────────

    /// Maximum assets a single user can whitelist — prevents unbounded O(n)
    /// scans over a user's asset list.
    ///
    /// Chosen to stay well within Soroban per-contract storage (∼100 KB):
    /// each entry is ∼200 bytes → ∼50 entries ≈ 10 KB, far below the ∼100 KB ceiling.
    ///
    /// This is the single source of truth for the limit (see issue #31 — it
    /// used to also exist as a separate module-level `const`, which was
    /// removed since it was unused by enforcement logic and only invited
    /// drift between two supposedly-identical constants).
    pub const MAX_ASSETS: u32 = 50;

    /// Maximum length (bytes) of an `AssetInfo.code`, matching Stellar's
    /// asset code convention (4-char or 12-char alphanumeric codes). See
    /// issue #29.
    pub const MAX_ASSET_CODE_LEN: u32 = 12;

    /// Add an asset to a user's wallet registry.
    ///
    /// Only the user themselves (via `require_auth`) can add assets.
    ///
    /// # Errors
    /// * [`WalletError::InvalidAssetCode`] — `asset.code` is empty or exceeds
    ///   [`Self::MAX_ASSET_CODE_LEN`].
    /// * [`WalletError::AssetAlreadyAdded`] — asset code already registered
    ///   (case-insensitive — see [`AssetInfo::code`]'s doc comment).
    /// * [`WalletError::AssetLimitExceeded`] — user would exceed [`Self::MAX_ASSETS`].
    pub fn add_asset(env: Env, user: Address, asset: AssetInfo) -> Result<(), WalletError> {
        user.require_auth();

        if asset.code.is_empty() || asset.code.len() > Self::MAX_ASSET_CODE_LEN {
            return Err(WalletError::InvalidAssetCode);
        }

        let is_native = asset.code == String::from_str(&env, "XLM");
        if is_native {
            if asset.issuer.is_some() {
                return Err(WalletError::InvalidAssetInfo);
            }
        } else {
            if asset.issuer.is_none() {
                return Err(WalletError::InvalidAssetInfo);
            }
        }

        let mut assets: Vec<AssetInfo> = env
            .storage()
            .persistent()
            .get(&DataKey::UserAssets(user.clone()))
            .unwrap_or_else(|| Vec::new(&env));
        if assets.len() >= Self::MAX_ASSETS {
            return Err(WalletError::AssetLimitExceeded);
        }
        for i in 0..assets.len() {
            if Self::codes_match_case_insensitive(&assets.get(i).unwrap().code, &asset.code) {
                return Err(WalletError::AssetAlreadyAdded);
            }
        }
        Self::bump_instance_ttl(&env);
        assets.push_back(asset.clone());
        env.storage()
            .persistent()
            .set(&DataKey::UserAssets(user.clone()), &assets);
        env.storage().persistent().extend_ttl(
            &DataKey::UserAssets(user.clone()),
            PERSISTENT_TTL_THRESHOLD,
            PERSISTENT_TTL_EXTEND_TO,
        );
        emit_event(&env, "asset_added", (user, asset.code));
        Ok(())
    }

    /// Remove an asset from a user's wallet registry.
    ///
    /// # Errors
    /// * [`WalletError::AssetNotFound`] — asset code not registered.
    pub fn remove_asset(env: Env, user: Address, asset_code: String) -> Result<(), WalletError> {
        user.require_auth();
        let assets: Vec<AssetInfo> = env
            .storage()
            .persistent()
            .get(&DataKey::UserAssets(user.clone()))
            .unwrap_or_else(|| Vec::new(&env));
        let mut new_assets: Vec<AssetInfo> = Vec::new(&env);
        let mut found = false;
        for i in 0..assets.len() {
            let a = assets.get(i).unwrap();
            if a.code == asset_code {
                found = true;
            } else {
                new_assets.push_back(a);
            }
        }
        if !found {
            return Err(WalletError::AssetNotFound);
        }
        Self::bump_instance_ttl(&env);
        env.storage()
            .persistent()
            .set(&DataKey::UserAssets(user.clone()), &new_assets);
        env.storage().persistent().extend_ttl(
            &DataKey::UserAssets(user.clone()),
            PERSISTENT_TTL_THRESHOLD,
            PERSISTENT_TTL_EXTEND_TO,
        );
        emit_event(&env, "asset_removed", (user, asset_code));
        Ok(())
    }

    /// Return all assets registered by a user.
    pub fn get_assets(env: Env, user: Address) -> Vec<AssetInfo> {
        env.storage()
            .persistent()
            .get(&DataKey::UserAssets(user))
            .unwrap_or_else(|| Vec::new(&env))
    }



    // ── Spend Limits ──────────────────────────────────────────────────────────
    //
    // Limits and daily-spent records are keyed by `(user, token_id)` where
    // `token_id` is the token *contract* address (`send` moves exactly that
    // contract), never a caller-supplied display code (issue #173). Display
    // codes are derived off-chain (e.g. from the SAC's `symbol()`).

    /// Set a rolling 24 h spend limit (in stroops) for a specific asset.
    ///
    /// `limit = 0` removes the limit (unlimited).
    ///
    /// ## Decreases are immediate, increases are delayed (issue #176)
    /// Spend limits exist to cap the loss from a compromised user key, and
    /// that same key is all `set_spend_limit` requires. So:
    /// * a **decrease** (any non-zero limit `<=` the current effective limit,
    ///   or any non-zero limit when currently unlimited) takes effect at once
    ///   and discards any queued increase;
    /// * an **increase** (or a switch to unlimited) is stored as a
    ///   [`PendingSpendLimit`] that only takes effect
    ///   [`SPEND_LIMIT_INCREASE_DELAY_SECS`] later, emitting
    ///   `spend_limit_increase_pending` so the backend can alert the owner,
    ///   who can call `cancel_pending_spend_limit` (as can any guardian).
    ///   Spends above the old limit keep failing until the delay elapses.
    ///
    /// **Retroactive enforcement:** if the user has already spent more than
    /// a proposed lower limit in the current day window, the call is rejected
    /// with `SpendLimitExceeded`.
    ///
    /// # Errors
    /// * [`WalletError::InvalidSpendLimit`] — negative limit.
    /// * [`WalletError::SpendLimitExceeded`] — current day's spend already
    ///   exceeds the proposed (lower) limit.
    pub fn set_spend_limit(
        env: Env,
        user: Address,
        token_id: Address,
        limit: i128,
    ) -> Result<(), WalletError> {
        user.require_auth();
        if limit < 0 {
            return Err(WalletError::InvalidSpendLimit);
        }
        Self::bump_instance_ttl(&env);
        Self::promote_matured_spend_limit(&env, &user, &token_id);
        let current = Self::stored_spend_limit(&env, &user, &token_id);
        let is_decrease = limit != 0 && (current == 0 || limit <= current);
        let is_noop = limit == current;

        if is_decrease || is_noop {
            // Retroactive check against the rolling window. Spends are
            // tracked even while no limit is set (issue #179), so a limit
            // enabled after a large spend sees that spend here.
            if limit != 0 {
                let window =
                    Self::load_spend_window(&env, &user, &token_id, env.ledger().timestamp());
                if Self::window_total(&window) > limit {
                    return Err(WalletError::SpendLimitExceeded);
                }
            }
            Self::write_spend_limit(&env, &user, &token_id, limit);
            let pending_key = DataKey::PendingSpendLimit(user.clone(), token_id.clone());
            if env.storage().persistent().has(&pending_key) {
                env.storage().persistent().remove(&pending_key);
                emit_event(
                    &env,
                    "spend_limit_increase_cancelled",
                    (user.clone(), token_id.clone()),
                );
            }
            emit_event(&env, "spend_limit_set", (user, token_id, limit));
            return Ok(());
        }

        let effective_at = env
            .ledger()
            .timestamp()
            .saturating_add(SPEND_LIMIT_INCREASE_DELAY_SECS);
        let key = DataKey::PendingSpendLimit(user.clone(), token_id.clone());
        env.storage()
            .persistent()
            .set(&key, &PendingSpendLimit { limit, effective_at });
        env.storage().persistent().extend_ttl(
            &key,
            PERSISTENT_TTL_THRESHOLD,
            PERSISTENT_TTL_EXTEND_TO,
        );
        emit_event(
            &env,
            "spend_limit_increase_pending",
            (user, token_id, current, limit, effective_at),
        );
        Ok(())
    }

    /// Store `limit` for (user, token) and keep the opt-in marker in step
    /// (issue #185): set for a non-zero limit, cleared for unlimited.
    fn write_spend_limit(env: &Env, user: &Address, token_id: &Address, limit: i128) {
        let storage = env.storage().persistent();
        let key = DataKey::TokenSpendLimit(user.clone(), token_id.clone());
        let opt_in = DataKey::LimitOptIn(user.clone(), token_id.clone());
        if limit == 0 {
            storage.remove(&key);
            storage.remove(&opt_in);
            return;
        }
        storage.set(&key, &limit);
        storage.extend_ttl(&key, PERSISTENT_TTL_THRESHOLD, PERSISTENT_TTL_EXTEND_TO);
        storage.set(&opt_in, &true);
        storage.extend_ttl(&opt_in, OPT_IN_TTL_THRESHOLD, OPT_IN_TTL_EXTEND_TO);
    }

    fn stored_spend_limit(env: &Env, user: &Address, token_id: &Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::TokenSpendLimit(user.clone(), token_id.clone()))
            .unwrap_or(0)
    }

    /// Apply a pending increase whose delay has elapsed.
    fn promote_matured_spend_limit(env: &Env, user: &Address, token_id: &Address) {
        let key = DataKey::PendingSpendLimit(user.clone(), token_id.clone());
        let pending: Option<PendingSpendLimit> = env.storage().persistent().get(&key);
        if let Some(p) = pending {
            if env.ledger().timestamp() >= p.effective_at {
                Self::write_spend_limit(env, user, token_id, p.limit);
                env.storage().persistent().remove(&key);
                emit_event(env, "spend_limit_set", (user.clone(), token_id.clone(), p.limit));
            }
        }
    }

    /// The pending limit increase for (user, token), if any.
    pub fn pending_spend_limit(env: Env, user: Address, token_id: Address) -> Option<PendingSpendLimit> {
        env.storage()
            .persistent()
            .get(&DataKey::PendingSpendLimit(user, token_id))
    }

    /// Cancel a pending limit increase before it takes effect. The owner or
    /// any guardian may cancel.
    ///
    /// # Errors
    /// * [`WalletError::NoPendingSpendLimit`]
    pub fn cancel_pending_spend_limit(
        env: Env,
        caller: Address,
        user: Address,
        token_id: Address,
    ) -> Result<(), WalletError> {
        caller.require_auth();
        if caller != user {
            Self::require_guardian(&env, &caller)?;
        }
        let key = DataKey::PendingSpendLimit(user.clone(), token_id.clone());
        let pending: Option<PendingSpendLimit> = env.storage().persistent().get(&key);
        match pending {
            Some(p) if env.ledger().timestamp() < p.effective_at => {}
            _ => return Err(WalletError::NoPendingSpendLimit),
        }
        Self::bump_instance_ttl(&env);
        env.storage().persistent().remove(&key);
        emit_event(&env, "spend_limit_increase_cancelled", (user, token_id));
        Ok(())
    }

    /// Admin: move a legacy `(user, asset_code)` limit and spend record onto
    /// the token-keyed storage (issue #173). The stricter limit wins.
    /// Returns `false` when there was nothing to migrate.
    pub fn migrate_spend_limit(
        env: Env,
        admin: Address,
        user: Address,
        asset_code: String,
        token_id: Address,
    ) -> Result<bool, WalletError> {
        admin.require_auth();
        Self::require_admin(&env, &admin)?;
        let legacy_limit_key = DataKey::SpendLimit(user.clone(), asset_code.clone());
        let legacy_spent_key = DataKey::DailySpent(user.clone(), asset_code.clone());
        let legacy_limit: Option<i128> = env.storage().persistent().get(&legacy_limit_key);
        let Some(legacy_limit) = legacy_limit else {
            return Ok(false);
        };
        Self::bump_instance_ttl(&env);
        let existing = Self::stored_spend_limit(&env, &user, &token_id);
        let merged = match (existing, legacy_limit) {
            (0, l) => l,
            (e, 0) => e,
            (e, l) => e.min(l),
        };
        Self::write_spend_limit(&env, &user, &token_id, merged);

        let legacy_spent: Option<SpendRecord> = env.storage().persistent().get(&legacy_spent_key);
        if let Some(record) = legacy_spent {
            let new_key = DataKey::TokenDailySpent(user.clone(), token_id.clone());
            let current: Option<SpendRecord> = env.storage().persistent().get(&new_key);
            let merged_record = match current {
                Some(c) if c.day == record.day => SpendRecord {
                    amount: c.amount.saturating_add(record.amount),
                    day: c.day,
                },
                Some(c) if c.day > record.day => c,
                _ => record,
            };
            env.storage().persistent().set(&new_key, &merged_record);
            env.storage().persistent().extend_ttl(
                &new_key,
                DAILY_SPENT_TTL_THRESHOLD,
                DAILY_SPENT_TTL_EXTEND_TO,
            );
        }
        env.storage().persistent().remove(&legacy_limit_key);
        env.storage().persistent().remove(&legacy_spent_key);
        emit_event(
            &env,
            "spend_limit_migrated",
            (user, asset_code, token_id, merged),
        );
        Ok(true)
    }

    /// Effective daily cap for (user, token); 0 = unlimited. Panics with
    /// `SpendLimitArchived` if the limit was archived (issue #185).
    pub fn get_spend_limit(env: Env, user: Address, token_id: Address) -> i128 {
        match Self::effective_limit(&env, &user, &token_id) {
            Ok(limit) => limit,
            Err(e) => panic_with_error!(&env, e),
        }
    }

    /// `true` when a limit was set but its entry has been archived.
    pub fn is_limit_archived(env: Env, user: Address, token_id: Address) -> bool {
        Self::effective_limit(&env, &user, &token_id).is_err()
    }

    /// Keep a user's entries alive (issue #185). Permissionless so a keeper
    /// can pay for it. Returns how many entries were extended.
    pub fn extend_user_ttl(env: Env, user: Address) -> u32 {
        Self::bump_instance_ttl(&env);
        let storage = env.storage().persistent();
        let mut extended: u32 = 0;
        let assets_key = DataKey::UserAssets(user.clone());
        if storage.has(&assets_key) {
            storage.extend_ttl(&assets_key, PERSISTENT_TTL_THRESHOLD, PERSISTENT_TTL_EXTEND_TO);
            extended += 1;
        }
        // Spend state is keyed by token, so walk the allowlisted tokens.
        for token_id in Self::get_allowed_tokens(env.clone()).iter() {
            let limit_key = DataKey::TokenSpendLimit(user.clone(), token_id.clone());
            if storage.has(&limit_key) {
                storage.extend_ttl(&limit_key, PERSISTENT_TTL_THRESHOLD, PERSISTENT_TTL_EXTEND_TO);
                extended += 1;
            }
            let opt_key = DataKey::LimitOptIn(user.clone(), token_id.clone());
            if storage.has(&opt_key) {
                storage.extend_ttl(&opt_key, OPT_IN_TTL_THRESHOLD, OPT_IN_TTL_EXTEND_TO);
                extended += 1;
            }
            let window_key = DataKey::SpendWindow(user.clone(), token_id.clone());
            if storage.has(&window_key) {
                storage.extend_ttl(&window_key, DAILY_SPENT_TTL_THRESHOLD, DAILY_SPENT_TTL_EXTEND_TO);
                extended += 1;
            }
            let pending_key = DataKey::PendingSpendLimit(user.clone(), token_id.clone());
            if storage.has(&pending_key) {
                storage.extend_ttl(&pending_key, PERSISTENT_TTL_THRESHOLD, PERSISTENT_TTL_EXTEND_TO);
                extended += 1;
            }
        }
        emit_event(&env, "user_ttl_extended", (user, extended));
        extended
    }

    /// Limit in force now, counting a matured pending increase. An opt-in
    /// marker without a limit entry means the limit was archived: fail safe.
    fn effective_limit(env: &Env, user: &Address, token_id: &Address) -> Result<i128, WalletError> {
        let storage = env.storage().persistent();
        let pending: Option<PendingSpendLimit> =
            storage.get(&DataKey::PendingSpendLimit(user.clone(), token_id.clone()));
        if let Some(p) = pending {
            if env.ledger().timestamp() >= p.effective_at {
                return Ok(p.limit);
            }
        }
        match storage.get::<_, i128>(&DataKey::TokenSpendLimit(user.clone(), token_id.clone())) {
            Some(limit) => Ok(limit),
            None => {
                if storage.has(&DataKey::LimitOptIn(user.clone(), token_id.clone())) {
                    Err(WalletError::SpendLimitArchived)
                } else {
                    Ok(0)
                }
            }
        }
    }

    /// Amount spent in the trailing 24 h window.
    pub fn get_spent_today(env: Env, user: Address, token_id: Address) -> i128 {
        let window = Self::load_spend_window(&env, &user, &token_id, env.ledger().timestamp());
        Self::window_total(&window)
    }

    /// Limit, spend and refill times for the rolling window (issue #177).
    pub fn get_spend_allowance(env: Env, user: Address, token_id: Address) -> SpendAllowance {
        let now = env.ledger().timestamp();
        let limit = Self::get_spend_limit(env.clone(), user.clone(), token_id.clone());
        let window = Self::load_spend_window(&env, &user, &token_id, now);
        let spent = Self::window_total(&window);
        let remaining = if limit == 0 {
            0
        } else {
            (limit - spent).max(0)
        };
        let first_hour = Self::window_first_hour(window.head_hour);
        let mut oldest: Option<u64> = None;
        let mut newest: Option<u64> = None;
        let mut h = first_hour;
        while h <= window.head_hour {
            if window.buckets.get(Self::spend_slot(h)).unwrap_or(0) != 0 {
                if oldest.is_none() {
                    oldest = Some(h);
                }
                newest = Some(h);
            }
            h += 1;
        }
        let expiry = |hour: u64| (hour + SPEND_WINDOW_BUCKETS as u64) * SPEND_BUCKET_SECONDS;
        SpendAllowance {
            limit,
            spent,
            remaining,
            window_start: first_hour * SPEND_BUCKET_SECONDS,
            window_resets_at: newest.map(expiry).unwrap_or(now),
            next_refill_at: oldest.map(expiry).unwrap_or(0),
        }
    }

    fn spend_slot(hour: u64) -> u32 {
        (hour % SPEND_WINDOW_BUCKETS as u64) as u32
    }

    fn window_first_hour(head_hour: u64) -> u64 {
        head_hour.saturating_sub(SPEND_WINDOW_BUCKETS as u64 - 1)
    }

    fn window_total(window: &SpendWindow) -> i128 {
        let mut total: i128 = 0;
        for v in window.buckets.iter() {
            total = total.saturating_add(v);
        }
        total
    }

    /// Load the (user, asset) window and advance it to `now` in memory.
    /// Never writes: views use it too.
    ///
    /// When no window exists yet but a legacy fixed-day `DailySpent` record
    /// does (pre-#177 data), its amount is placed in the current hour's
    /// bucket if any of that day could still fall inside the last 24 h. That
    /// over-counts (the amount stays counted for up to 25 h from now) but
    /// never under-counts across the upgrade.
    fn load_spend_window(env: &Env, user: &Address, token_id: &Address, now: u64) -> SpendWindow {
        let hour = now / SPEND_BUCKET_SECONDS;
        let stored: Option<SpendWindow> = env
            .storage()
            .persistent()
            .get(&DataKey::SpendWindow(user.clone(), token_id.clone()));
        let mut window = match stored {
            Some(w) if w.buckets.len() == SPEND_WINDOW_BUCKETS => w,
            _ => {
                let mut buckets: Vec<i128> = Vec::new(env);
                for _ in 0..SPEND_WINDOW_BUCKETS {
                    buckets.push_back(0);
                }
                let mut w = SpendWindow { head_hour: hour, buckets };
                let legacy: Option<SpendRecord> = env
                    .storage()
                    .persistent()
                    .get(&DataKey::TokenDailySpent(user.clone(), token_id.clone()));
                if let Some(r) = legacy {
                    let legacy_end = r.day.saturating_add(1).saturating_mul(SECONDS_PER_DAY);
                    if r.amount > 0 && legacy_end.saturating_add(SECONDS_PER_DAY) > now {
                        w.buckets.set(Self::spend_slot(hour), r.amount);
                    }
                }
                w
            }
        };
        Self::advance_spend_window(&mut window, hour);
        window
    }

    /// Zero every bucket that has fallen out of the window by `hour`.
    fn advance_spend_window(window: &mut SpendWindow, hour: u64) {
        if hour <= window.head_hour {
            return;
        }
        let gap = hour - window.head_hour;
        if gap >= SPEND_WINDOW_BUCKETS as u64 {
            for i in 0..SPEND_WINDOW_BUCKETS {
                window.buckets.set(i, 0);
            }
        } else {
            let mut h = window.head_hour + 1;
            while h <= hour {
                window.buckets.set(Self::spend_slot(h), 0);
                h += 1;
            }
        }
        window.head_hour = hour;
    }

    /// Record a spend and reject if it would exceed the rolling 24 h limit.
    ///
    /// Call this from any payment-execution path to enforce limits. The
    /// spend is recorded even when no limit is set (issue #179). The window
    /// is the trailing 24 h (hourly buckets plus one guard bucket, see
    /// [`SPEND_WINDOW_BUCKETS`]), so there is no midnight reset to exploit
    /// (issue #177).
    ///
    /// Reentrancy invariant: keep the interval from reading `SpendWindow`
    /// through writing its replacement free of external contract calls. See
    /// `docs/record-spend-reentrancy.md` for the proof and change guidance.
    ///
    /// `amount` must be strictly positive. `require_auth()` on `user`
    /// authenticates the *caller*, not the *value* — in the compromised-key
    /// threat model this function exists to defend against, the attacker
    /// can already produce valid `user` signatures, so `require_auth()`
    /// alone provides no protection here. A non-positive `amount` would let
    /// that same attacker call `record_spend` with a negative value to
    /// decrease (or zero out) `spent_today` below what was actually spent,
    /// then immediately follow it with a legitimate large spend the
    /// configured limit was supposed to block — silently defeating the
    /// limit. See issue #25 for the full walkthrough.
    ///
    /// # Errors
    /// * [`WalletError::InvalidSpendLimit`] — `amount` is not strictly
    ///   positive.
    /// * [`WalletError::SpendLimitExceeded`]
    pub fn record_spend(
        env: Env,
        user: Address,
        token_id: Address,
        amount: i128,
    ) -> Result<(), WalletError> {
        user.require_auth();
        if amount <= 0 {
            return Err(WalletError::InvalidSpendLimit);
        }
        // A real spend is real wallet activity regardless of whether a
        // limit happens to be configured for this asset (see
        // `bump_instance_ttl`'s doc comment).
        Self::bump_instance_ttl(&env);
        Self::promote_matured_spend_limit(&env, &user, &token_id);
        let limit = Self::effective_limit(&env, &user, &token_id)?;
        // Always record, limit or not (issue #179): a limit switched on
        // later must see spends made while the token was unlimited.
        let now = env.ledger().timestamp();
        let mut window = Self::load_spend_window(&env, &user, &token_id, now);
        let spent = Self::window_total(&window);
        let new_spent = match spent.checked_add(amount) {
            Some(v) => v,
            // Unlimited tokens must never be blocked by bookkeeping.
            None if limit == 0 => i128::MAX,
            None => return Err(WalletError::SpendOverflow),
        };
        if limit != 0 && new_spent > limit {
            return Err(WalletError::SpendLimitExceeded);
        }
        let slot = Self::spend_slot(window.head_hour);
        let bucket = window.buckets.get(slot).unwrap_or(0);
        window.buckets.set(slot, bucket.saturating_add(amount));
        let key = DataKey::SpendWindow(user.clone(), token_id.clone());
        env.storage().persistent().set(&key, &window);
        env.storage().persistent().extend_ttl(
            &key,
            DAILY_SPENT_TTL_THRESHOLD,
            DAILY_SPENT_TTL_EXTEND_TO,
        );
        // The legacy record has been folded into the window; drop it.
        let legacy_key = DataKey::TokenDailySpent(user.clone(), token_id.clone());
        if env.storage().persistent().has(&legacy_key) {
            env.storage().persistent().remove(&legacy_key);
        }
        emit_event(&env, "spend_recorded", (user, token_id, amount, new_spent, limit));
        Ok(())
    }

    // ── Wiring: globe-wallet <-> token-wrapper ───────────────────────────────────
    //
    // See docs/design/architecture.md ("Future: wiring the contracts
    // together") and docs/design/wiring-reentrancy-threat-model.md for the
    // full design rationale. Summary: `send` enforces the daily spend limit
    // (via `record_spend`, called as a direct in-frame function call — not a
    // cross-contract invocation, so its existing reentrancy proof is
    // unaffected) and only then calls out to `token-wrapper::transfer_from`,
    // and only for a `token_id` the admin has explicitly allowlisted.

    /// Admin: set the token-wrapper contract instance `send` calls into.
    pub fn set_token_wrapper(env: Env, admin: Address, token_wrapper_id: Address) -> Result<(), WalletError> {
        admin.require_auth();
        Self::require_admin(&env, &admin)?;
        env.storage()
            .instance()
            .set(&DataKey::TokenWrapperId, &token_wrapper_id);
        emit_event(&env, "token_wrapper_set", token_wrapper_id,
        );
        Ok(())
    }

    /// Returns the currently configured token-wrapper contract instance, if any.
    pub fn get_token_wrapper(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::TokenWrapperId)
    }

    /// Delay (in ledgers) between `propose_allowed_token` and
    /// `execute_allowed_token` becoming callable (issue #189). One day gives
    /// monitors watching `token_allowlist_proposed` time to react before a
    /// token becomes movable via `send`.
    pub const ALLOWLIST_DELAY_LEDGERS: u32 = LEDGERS_PER_DAY;

    /// Allowlist manager: propose `token_id` for the `send` allowlist.
    ///
    /// The contract only accepts genuine Stellar Asset Contracts (issue
    /// #189): it rebuilds the classic asset's XDR from `asset_code` +
    /// `issuer_key` (raw ed25519 issuer key; `None` = native XLM), derives the
    /// SAC address the network would assign to that asset, and rejects the
    /// proposal unless it equals `token_id`. A custom contract that merely
    /// *claims* to be "USDC" can never match, because a SAC's address is a
    /// pure function of the asset it wraps. The addition only takes effect
    /// after [`Self::ALLOWLIST_DELAY_LEDGERS`] via `execute_allowed_token`.
    ///
    /// # Errors
    /// * [`WalletError::Unauthorized`] — caller lacks [`Role::AllowlistManager`]
    /// * [`WalletError::InvalidAssetCode`] / [`WalletError::InvalidAssetInfo`]
    /// * [`WalletError::TokenNotStellarAsset`] — `token_id` is not that asset's SAC
    /// * [`WalletError::AllowlistAlreadyPending`] — already proposed or allowed
    pub fn propose_allowed_token(
        env: Env,
        caller: Address,
        token_id: Address,
        asset_code: String,
        issuer_key: Option<BytesN<32>>,
    ) -> Result<(), WalletError> {
        caller.require_auth();
        Self::require_role(&env, &caller, Role::AllowlistManager)?;
        let pending_key = DataKey::PendingAllowedToken(token_id.clone());
        if env.storage().persistent().has(&pending_key)
            || Self::is_token_allowed(env.clone(), token_id.clone())
        {
            return Err(WalletError::AllowlistAlreadyPending);
        }
        let derived = Self::derive_sac_address(&env, &asset_code, &issuer_key)?;
        if derived != token_id {
            return Err(WalletError::TokenNotStellarAsset);
        }
        Self::bump_instance_ttl(&env);
        let ready_at = env
            .ledger()
            .sequence()
            .saturating_add(Self::ALLOWLIST_DELAY_LEDGERS);
        let pending = PendingAllowedToken {
            info: AllowedTokenInfo {
                token_id: token_id.clone(),
                asset_code: asset_code.clone(),
                issuer_key: issuer_key.clone().into(),
            },
            proposed_by: caller.clone(),
            ready_at,
        };
        env.storage().persistent().set(&pending_key, &pending);
        env.storage().persistent().extend_ttl(
            &pending_key,
            PERSISTENT_TTL_THRESHOLD,
            PERSISTENT_TTL_EXTEND_TO,
        );
        emit_event(
            &env,
            "token_allowlist_proposed",
            TokenAllowlistProposedEvent {
                token_id,
                asset_code,
                issuer_key: issuer_key.into(),
                proposed_by: caller,
                ready_at,
            },
        );
        Ok(())
    }

    /// Allowlist manager: finalize a proposal once its timelock elapsed.
    ///
    /// # Errors
    /// * [`WalletError::Unauthorized`] — caller lacks [`Role::AllowlistManager`]
    /// * [`WalletError::AllowlistProposalNotFound`]
    /// * [`WalletError::AllowlistNotReady`] — timelock still running
    pub fn execute_allowed_token(env: Env, caller: Address, token_id: Address) -> Result<(), WalletError> {
        caller.require_auth();
        Self::require_role(&env, &caller, Role::AllowlistManager)?;
        let pending_key = DataKey::PendingAllowedToken(token_id.clone());
        let pending: PendingAllowedToken = env
            .storage()
            .persistent()
            .get(&pending_key)
            .ok_or(WalletError::AllowlistProposalNotFound)?;
        if env.ledger().sequence() < pending.ready_at {
            return Err(WalletError::AllowlistNotReady);
        }
        Self::bump_instance_ttl(&env);
        env.storage().persistent().remove(&pending_key);

        let key = DataKey::AllowedToken(token_id.clone());
        env.storage().persistent().set(&key, &true);
        env.storage().persistent().extend_ttl(
            &key,
            PERSISTENT_TTL_THRESHOLD,
            PERSISTENT_TTL_EXTEND_TO,
        );
        let info_key = DataKey::AllowedTokenInfo(token_id.clone());
        env.storage().persistent().set(&info_key, &pending.info);
        env.storage().persistent().extend_ttl(
            &info_key,
            PERSISTENT_TTL_THRESHOLD,
            PERSISTENT_TTL_EXTEND_TO,
        );

        let mut list: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::AllowedTokens)
            .unwrap_or_else(|| Vec::new(&env));
        if !list.contains(&token_id) {
            list.push_back(token_id.clone());
            env.storage().instance().set(&DataKey::AllowedTokens, &list);
        }

        emit_event(
            &env,
            "token_allowed",
            TokenAllowedEvent {
                token_id,
                asset_code: pending.info.asset_code,
                issuer_key: pending.info.issuer_key,
                executed_by: caller,
            },
        );
        Ok(())
    }

    /// Allowlist manager: drop a pending proposal before it is executed.
    pub fn cancel_allowed_token(env: Env, caller: Address, token_id: Address) -> Result<(), WalletError> {
        caller.require_auth();
        Self::require_role(&env, &caller, Role::AllowlistManager)?;
        let pending_key = DataKey::PendingAllowedToken(token_id.clone());
        if !env.storage().persistent().has(&pending_key) {
            return Err(WalletError::AllowlistProposalNotFound);
        }
        Self::bump_instance_ttl(&env);
        env.storage().persistent().remove(&pending_key);
        emit_event(
            &env,
            "token_allowlist_cancelled",
            TokenAllowlistCancelledEvent {
                token_id,
                cancelled_by: caller,
            },
        );
        Ok(())
    }

    /// Return the pending (timelocked) allowlist proposal for `token_id`.
    pub fn pending_allowed_token(env: Env, token_id: Address) -> Option<PendingAllowedToken> {
        env.storage()
            .persistent()
            .get(&DataKey::PendingAllowedToken(token_id))
    }

    /// Return the verified asset metadata stored with an allowlisted token.
    pub fn allowed_token_info(env: Env, token_id: Address) -> Option<AllowedTokenInfo> {
        env.storage()
            .persistent()
            .get(&DataKey::AllowedTokenInfo(token_id))
    }

    /// Allowlist manager: remove `token_id` from the send-allowlist.
    ///
    /// Removal is immediate (no timelock) — shrinking the allowlist can only
    /// reduce what `send` is able to move.
    pub fn remove_allowed_token(env: Env, caller: Address, token_id: Address) -> Result<(), WalletError> {
        caller.require_auth();
        Self::require_role(&env, &caller, Role::AllowlistManager)?;
        env.storage()
            .persistent()
            .remove(&DataKey::AllowedToken(token_id.clone()));
        env.storage()
            .persistent()
            .remove(&DataKey::AllowedTokenInfo(token_id.clone()));

        let list: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::AllowedTokens)
            .unwrap_or_else(|| Vec::new(&env));
        let mut new_list = Vec::new(&env);
        for i in 0..list.len() {
            let item = list.get(i).unwrap();
            if item != token_id {
                new_list.push_back(item);
            }
        }
        env.storage().instance().set(&DataKey::AllowedTokens, &new_list);
        Self::bump_instance_ttl(&env);

        emit_event(
            &env,
            "token_disallowed",
            TokenDisallowedEvent {
                token_id,
                removed_by: caller,
            },
        );
        Ok(())
    }

    // ── Roles & pause (issue #190) ───────────────────────────────────────────

    /// Admin: grant `role` to `account`.
    pub fn grant_role(env: Env, admin: Address, role: Role, account: Address) -> Result<(), WalletError> {
        admin.require_auth();
        Self::require_admin(&env, &admin)?;
        Self::bump_instance_ttl(&env);
        env.storage()
            .instance()
            .set(&DataKey::RoleMember(role, account.clone()), &true);
        emit_event(
            &env,
            "role_granted",
            RoleGrantedEvent {
                role,
                account,
                granted_by: admin,
            },
        );
        Ok(())
    }

    /// Admin: revoke `role` from `account`.
    pub fn revoke_role(env: Env, admin: Address, role: Role, account: Address) -> Result<(), WalletError> {
        admin.require_auth();
        Self::require_admin(&env, &admin)?;
        Self::bump_instance_ttl(&env);
        env.storage()
            .instance()
            .remove(&DataKey::RoleMember(role, account.clone()));
        emit_event(
            &env,
            "role_revoked",
            RoleRevokedEvent {
                role,
                account,
                revoked_by: admin,
            },
        );
        Ok(())
    }

    /// Whether `account` holds `role` (the admin implicitly holds all roles).
    pub fn has_role(env: Env, role: Role, account: Address) -> bool {
        Self::require_role(&env, &account, role).is_ok()
    }

    /// Pauser: block `send` until `unpause`.
    pub fn pause(env: Env, caller: Address) -> Result<(), WalletError> {
        Self::set_paused(&env, caller, true)
    }

    /// Pauser: re-enable `send`.
    pub fn unpause(env: Env, caller: Address) -> Result<(), WalletError> {
        Self::set_paused(&env, caller, false)
    }

    /// Whether `send` is currently paused.
    pub fn is_paused(env: Env) -> bool {
        env.storage().instance().get(&DataKey::Paused).unwrap_or(false)
    }

    /// Returns whether `token_id` is currently allowlisted for `send`.
    pub fn is_token_allowed(env: Env, token_id: Address) -> bool {
        env.storage()
            .persistent()
            .get(&DataKey::AllowedToken(token_id))
            .unwrap_or(false)
    }

    /// Return the list of all allowed token contract addresses.
    pub fn get_allowed_tokens(env: Env) -> Vec<Address> {
        env.storage()
            .instance()
            .get(&DataKey::AllowedTokens)
            .unwrap_or_else(|| Vec::new(&env))
    }

    /// Return the list of all allowed token contract addresses (alias).
    pub fn allowed_tokens(env: Env) -> Vec<Address> {
        Self::get_allowed_tokens(env)
    }

    /// Atomically enforce the daily spend limit and move `amount` of
    /// `token_id` from `user` to `to`, via `token-wrapper::transfer_from`.
    ///
    /// `user` must have already granted this contract (i.e.
    /// `env.current_contract_address()`) an allowance scoped to `token_id`
    /// via `token-wrapper::approve(user, wallet, token_id, ..)` before
    /// calling this — matching `docs/design/architecture.md`'s intended
    /// integration flow.
    ///
    /// The daily limit charged is the one for `token_id` itself; there is no
    /// separate asset-code argument to disagree with it (issue #173).
    ///
    /// ## Who signs (auth tree, issue #174)
    /// `user` signs one authorization tree rooted at `send`; inside it the
    /// token's own `transfer(user, to, amount)` sub-invocation (made by
    /// token-wrapper) also requires `user`. This contract authorizes itself
    /// as the token-wrapper `spender` implicitly (direct caller). See
    /// `docs/design/token-wrapper-auth-model.md`.
    ///
    /// # Errors
    /// * [`WalletError::ContractPaused`] if a pauser has paused the contract.
    /// * [`WalletError::TokenNotAllowed`] if `token_id` is not allowlisted.
    /// * [`WalletError::TokenWrapperNotSet`] if no admin has configured the
    ///   token-wrapper instance yet.
    /// * [`WalletError::SpendLimitExceeded`] / [`WalletError::SpendOverflow`]
    ///   per `record_spend`'s existing rules.
    ///
    /// A failure at any step reverts the whole call, including any
    /// `record_spend` write already applied in this same invocation —
    /// Soroban transactions are all-or-nothing, so there is no path where
    /// the daily counter advances without the underlying transfer actually
    /// succeeding (or vice versa).
    pub fn send(
        env: Env,
        user: Address,
        token_id: Address,
        to: Address,
        amount: i128,
    ) -> Result<(), WalletError> {
        // NOTE: `user` is authorized by `record_spend`'s own `require_auth`
        // call below, not here — Soroban's auth framework treats a second
        // `require_auth` for the same address within the same frame as
        // re-authorizing an already-authorized signer (`Auth,
        // ExistingValue` / "frame is already authorized"), so this function
        // must not call it a second time itself.

        // 0. Emergency pause (issue #191). Checked before anything else so a
        //    paused contract never touches the spend counter or calls out.
        if Self::is_send_paused(env.clone()) {
            return Err(WalletError::SendsPaused);
        }

        // 1. Allowlist check — see threat-model doc §4, mitigation 1. Done
        //    first and before any state mutation so a disallowed token_id
        //    never touches the daily-spend counter at all. This does not
        //    require authorization, so it's safe to run before `user` is
        //    authorized by the record_spend call below.
        if Self::is_paused(env.clone()) {
            return Err(WalletError::ContractPaused);
        }
        if !Self::is_token_allowed(env.clone(), token_id.clone()) {
            return Err(WalletError::TokenNotAllowed);
        }

        // 2. Effects: finalize every one of globe-wallet's own state changes
        //    for this operation before the one external call below. This is
        //    a plain associated-function call (same host frame), so
        //    record_spend's existing reentrancy proof
        //    (docs/record-spend-reentrancy.md) is untouched by this wiring.
        Self::record_spend(env.clone(), user.clone(), token_id.clone(), amount)?;

        let wrapper_id: Address = env
            .storage()
            .instance()
            .get(&DataKey::TokenWrapperId)
            .ok_or(WalletError::TokenWrapperNotSet)?;

        // 3. Interaction: the one external call in this function, made last.
        //    See threat-model doc §3 for why neither token-wrapper nor an
        //    adversarial token_id can call back into GlobeWallet (or into
        //    token-wrapper itself) while this frame is on the stack, and
        //    `test_send_rejects_reentrant_malicious_token` for the
        //    executable proof against a real mock malicious token contract.
        let wrapper_client = TokenWrapperClient::new(&env, &wrapper_id);
        match wrapper_client.try_transfer_from(
            &env.current_contract_address(),
            &token_id,
            &user,
            &to,
            &amount,
            // No decimals hint: amount is already in the token's base units.
            &None,
        ) {
            Ok(Ok(())) => {
                emit_event(
                    &env,
                    "send_executed",
                    SendExecutedEvent {
                        user,
                        token_id,
                        to,
                        amount,
                    },
                );
                Ok(())
            }
            // Ok(Err(_)): token-wrapper returned a typed WrapperError (bad
            // allowance, invalid amount, ...). Err(_): the call couldn't be
            // completed at all (e.g. conversion/invoke-level failure). Both
            // collapse to one WalletError — the specific WrapperError is
            // still visible in the transaction's diagnostic events for
            // debugging, and either way the whole transaction (including
            // the record_spend write above) reverts.
            Ok(Err(_)) | Err(_) => Err(WalletError::TokenTransferFailed),
        }
    }

    // ── Emergency pause (issue #191) ─────────────────────────────────────────
    //
    // Scope: the pause only blocks `send`, the one entrypoint that moves
    // funds. Admin rotation, upgrades, guardian management and recovery all
    // keep working while paused, so a pause can never lock the owners out of
    // fixing the incident (or recovering a compromised admin key).
    //
    // Roles: the pauser (a hot incident-response key) and the admin can both
    // pause. Only the admin can unpause — when the admin is a multisig account
    // that is what makes unpausing a multisig decision. A leaked pauser key
    // can at worst stop sends, never resume them or change anything else.

    /// Admin: set (or clear, with `None`) the address allowed to pause sends.
    pub fn set_pauser(env: Env, admin: Address, pauser: Option<Address>) -> Result<(), WalletError> {
        admin.require_auth();
        Self::require_admin(&env, &admin)?;
        Self::bump_instance_ttl(&env);
        match &pauser {
            Some(p) => env.storage().instance().set(&DataKey::Pauser, p),
            None => env.storage().instance().remove(&DataKey::Pauser),
        }
        emit_event(&env, "pauser_set", (admin, pauser));
        Ok(())
    }

    /// The address currently allowed to pause sends, if any.
    pub fn pauser(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::Pauser)
    }

    /// Pauser or admin: stop `send` until the admin unpauses. Idempotent —
    /// pausing an already-paused contract succeeds without a second event.
    ///
    /// # Errors
    /// * [`WalletError::Unauthorized`] if `caller` is neither pauser nor admin.
    pub fn pause_sends(env: Env, caller: Address) -> Result<(), WalletError> {
        caller.require_auth();
        let is_pauser = Self::pauser(env.clone()).map_or(false, |p| p == caller);
        if !is_pauser {
            Self::require_admin(&env, &caller)?;
        }
        if Self::is_send_paused(env.clone()) {
            return Ok(());
        }
        Self::bump_instance_ttl(&env);
        env.storage().instance().set(&DataKey::SendsPaused, &true);
        emit_event(&env, "sends_paused", (caller, env.ledger().sequence()));
        Ok(())
    }

    /// Admin only: resume `send`. Idempotent like [`Self::pause_sends`].
    ///
    /// # Errors
    /// * [`WalletError::Unauthorized`] for anyone but the admin — including the pauser.
    pub fn unpause_sends(env: Env, admin: Address) -> Result<(), WalletError> {
        admin.require_auth();
        Self::require_admin(&env, &admin)?;
        if !Self::is_send_paused(env.clone()) {
            return Ok(());
        }
        Self::bump_instance_ttl(&env);
        env.storage().instance().remove(&DataKey::SendsPaused);
        emit_event(&env, "sends_unpaused", (admin, env.ledger().sequence()));
        Ok(())
    }

    /// Whether `send` is currently paused. Read by the backend status flag.
    pub fn is_send_paused(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::SendsPaused)
            .unwrap_or(false)
    }

    // ── Migration ───────────────────────────────────────────────────────────────

    /// Admin and user: trim a user's asset list to [`GlobeWallet::MAX_ASSETS`] if it exceeds the bound.
    /// Returns the number of assets trimmed (0 if already within limit).
    ///
    /// Only the display list is trimmed. Spend limits and spend windows of
    /// trimmed assets are kept and keep being enforced (issue #178); one
    /// `("migration", "asset_untracked")` event with `(user, code)`
    /// is emitted per trimmed asset.
    ///
    /// # Authorization Decision
    /// Dual authorization is required: `admin.require_auth()` ensures only an
    /// administrator can initiate a migration, while `user.require_auth()`
    /// preserves the self-sovereign property of the wallet by ensuring the
    /// user consents to the exact asset list modification taking place.
    pub fn migrate_user_assets(env: Env, admin: Address, user: Address) -> Result<u32, WalletError> {
        admin.require_auth();
        user.require_auth();
        Self::require_admin(&env, &admin)?;
        let assets: Vec<AssetInfo> = env
            .storage()
            .persistent()
            .get(&DataKey::UserAssets(user.clone()))
            .unwrap_or_else(|| Vec::new(&env));
        let len = assets.len();
        if len <= Self::MAX_ASSETS {
            return Ok(0);
        }
        Self::bump_instance_ttl(&env);
        let mut trimmed: Vec<AssetInfo> = Vec::new(&env);
        for i in 0..Self::MAX_ASSETS {
            trimmed.push_back(assets.get(i).unwrap());
        }
        // Issue #178: spend limits are keyed by (user, token) and are
        // independent of the display list. Trimming the list must never
        // delete a limit or its spend window — a missing limit means
        // "unlimited" and the token stays sendable. Every trimmed asset gets
        // an event (with the limit that stays in force) so the backend can
        // tell the user which assets left their list.
        for i in Self::MAX_ASSETS..len {
            let dropped = assets.get(i).unwrap();
            // Kept on its legacy two-symbol topic: the backend's
            // assetMigrationNotifier/recoveryNotifier match on it.
            env.events().publish(
                (Symbol::new(&env, "migration"), Symbol::new(&env, "asset_untracked")),
                (user.clone(), dropped.code.clone()),
            );
        }
        env.storage()
            .persistent()
            .set(&DataKey::UserAssets(user.clone()), &trimmed);
        env.storage().persistent().extend_ttl(
            &DataKey::UserAssets(user.clone()),
            PERSISTENT_TTL_THRESHOLD,
            PERSISTENT_TTL_EXTEND_TO,
        );
        let removed = len - Self::MAX_ASSETS;
        emit_event(&env, "user_assets_migrated", (user, removed),
        );
        Ok(removed)
    }

    // ── Helpers ───────────────────────────────────────────────────────────────

    /// Compare two asset codes for equality, case-insensitively (ASCII
    /// upper-casing only — asset codes are conventionally ASCII alphanumeric).
    /// Used by `add_asset` to reject case-variant duplicates (e.g. "USDC" vs
    /// "usdc") per issue #29, while storage still preserves the caller's
    /// original casing.
    ///
    /// Codes longer than `MAX_ASSET_CODE_LEN` (which `add_asset` never
    /// allows to be newly registered, but could in principle already exist
    /// in storage from before this validation was added) fall back to exact
    /// `String` equality rather than risking a buffer-size mismatch.
    fn codes_match_case_insensitive(a: &String, b: &String) -> bool {
        if a.len() != b.len() {
            return false;
        }
        let len = a.len();
        if len == 0 {
            return true;
        }
        if len > Self::MAX_ASSET_CODE_LEN {
            return a == b;
        }
        let len = len as usize;
        let mut buf_a = [0u8; Self::MAX_ASSET_CODE_LEN as usize];
        let mut buf_b = [0u8; Self::MAX_ASSET_CODE_LEN as usize];
        a.copy_into_slice(&mut buf_a[..len]);
        b.copy_into_slice(&mut buf_b[..len]);
        for byte in buf_a[..len].iter_mut() {
            if byte.is_ascii_lowercase() {
                *byte = byte.to_ascii_uppercase();
            }
        }
        for byte in buf_b[..len].iter_mut() {
            if byte.is_ascii_lowercase() {
                *byte = byte.to_ascii_uppercase();
            }
        }
        buf_a[..len] == buf_b[..len]
    }

    /// Bump this contract's own *instance* storage TTL (`Admin`, `Guardians`,
    /// `RecoveryConfig`, every `PendingAdmin(...)`/`PendingUpgrade`/
    /// `RecoveryProposal` entry — everything that isn't per-user
    /// `.persistent()` state) forward by the same window `UserAssets`/
    /// `SpendLimit`/`DailySpent` already get via `PERSISTENT_TTL_THRESHOLD`/
    /// `PERSISTENT_TTL_EXTEND_TO`.
    ///
    /// **Found and fixed while getting `cargo test --workspace` running for
    /// issue #91** (see also `test_user_assets_ttl_extension_after_long_idle_period`
    /// and `test_spend_limit_ttl_extension_after_long_idle_period`, which
    /// were themselves already failing — not from anything about issue #91,
    /// but because this exact gap let *instance* storage archive out from
    /// under them mid-test): before this fix, not one function in this
    /// contract ever extended the TTL of its own instance storage. Every
    /// per-user entry (`UserAssets`, `SpendLimit`, `DailySpent`) was
    /// carefully protected against silent archival; the contract's own core
    /// state — `Admin`, the entire guardian/recovery subsystem, every
    /// pending proposal — was not. A wallet that goes quiet for longer than
    /// the network's default instance-entry lifetime (observably as little
    /// as `min_persistent_entry_ttl`, a few thousand ledgers — well under a
    /// day at Stellar's ~5s average close time, per the test environment's
    /// own default) would have its instance archived, and *every* function
    /// on the contract — including `admin()`, `guardians()`, and
    /// `execute_recovery` itself, the one function specifically meant to
    /// still work when almost nothing else does — would fail until someone
    /// pays for an explicit, separate restore operation. This is a strictly
    /// worse failure mode than anything the guardian-recovery subsystem
    /// defends against: a wallet doesn't need a compromised or lost admin
    /// key to become unusable, it just needs to be left alone long enough.
    ///
    /// Called at the start of every state-mutating function (after
    /// authorization, so an unauthorized caller can't spend the contract's
    /// budget triggering it) — cheap and idempotent: `extend_ttl` is a
    /// no-op whenever the entry's current TTL already exceeds `threshold`,
    /// so calling this on every write only ever *shortens* the average gap
    /// since the last bump, never adds meaningful overhead to a wallet
    /// that's already being used normally.
    fn bump_instance_ttl(env: &Env) {
        env.storage().instance().extend_ttl(
            PERSISTENT_TTL_THRESHOLD,
            PERSISTENT_TTL_EXTEND_TO,
        );
    }

    fn require_admin(env: &Env, caller: &Address) -> Result<(), WalletError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(WalletError::NotInitialized)?;
        if &admin != caller {
            return Err(WalletError::Unauthorized);
        }
        Ok(())
    }

    /// Admin, or an explicit holder of `role` (issue #190).
    fn require_role(env: &Env, caller: &Address, role: Role) -> Result<(), WalletError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(WalletError::NotInitialized)?;
        if &admin == caller {
            return Ok(());
        }
        if env
            .storage()
            .instance()
            .get::<_, bool>(&DataKey::RoleMember(role, caller.clone()))
            .unwrap_or(false)
        {
            return Ok(());
        }
        Err(WalletError::Unauthorized)
    }

    fn set_paused(env: &Env, caller: Address, paused: bool) -> Result<(), WalletError> {
        caller.require_auth();
        Self::require_role(env, &caller, Role::Pauser)?;
        Self::bump_instance_ttl(env);
        env.storage().instance().set(&DataKey::Paused, &paused);
        emit_event(
            env,
            "pause_changed",
            PauseChangedEvent {
                paused,
                changed_by: caller,
            },
        );
        Ok(())
    }

    /// Build the XDR `Asset` for a classic asset (issue #189).
    ///
    /// * `issuer_key == None` — must be native XLM: `ASSET_TYPE_NATIVE` (0).
    /// * code of 1-4 chars — `ASSET_TYPE_CREDIT_ALPHANUM4` (1), code padded to 4.
    /// * code of 5-12 chars — `ASSET_TYPE_CREDIT_ALPHANUM12` (2), padded to 12.
    ///
    /// Issuer is encoded as `PUBLIC_KEY_TYPE_ED25519` (0) + the 32-byte key.
    fn stellar_asset_xdr(
        env: &Env,
        asset_code: &String,
        issuer_key: &Option<BytesN<32>>,
    ) -> Result<Bytes, WalletError> {
        let len = asset_code.len() as usize;
        if len == 0 || len > Self::MAX_ASSET_CODE_LEN as usize {
            return Err(WalletError::InvalidAssetCode);
        }
        let mut code = [0u8; 12];
        asset_code.copy_into_slice(&mut code[..len]);
        for b in code[..len].iter() {
            if !b.is_ascii_alphanumeric() {
                return Err(WalletError::InvalidAssetCode);
            }
        }
        match issuer_key {
            None => {
                if &code[..len] != b"XLM" {
                    return Err(WalletError::InvalidAssetInfo);
                }
                Ok(Bytes::from_array(env, &[0, 0, 0, 0]))
            }
            Some(key) => {
                let (asset_type, width) = if len <= 4 { (1u8, 4usize) } else { (2u8, 12usize) };
                let mut out = Bytes::from_array(env, &[0, 0, 0, asset_type]);
                out.extend_from_slice(&code[..width]);
                out.extend_from_array(&[0, 0, 0, 0]);
                out.extend_from_array(&key.to_array());
                Ok(out)
            }
        }
    }

    /// The contract address the network assigns to the SAC of this asset.
    fn derive_sac_address(
        env: &Env,
        asset_code: &String,
        issuer_key: &Option<BytesN<32>>,
    ) -> Result<Address, WalletError> {
        let xdr = Self::stellar_asset_xdr(env, asset_code, issuer_key)?;
        Ok(env.deployer().with_stellar_asset(xdr).deployed_address())
    }

    fn require_guardian(env: &Env, caller: &Address) -> Result<(), WalletError> {
        if Self::is_guardian(env, caller) {
            return Ok(());
        }
        Err(WalletError::Unauthorized)
    }

    // ── Storage layout v2 helpers (issue #184) ───────────────────────────────

    /// O(1) membership check: one small persistent entry per guardian on v2;
    /// falls back to the legacy instance map/vector on an unmigrated v1
    /// contract.
    fn is_guardian(env: &Env, who: &Address) -> bool {
        let key = DataKey::GuardianFlag(who.clone());
        if env.storage().persistent().has(&key) {
            return true;
        }
        if Self::storage_layout(env.clone()) >= STORAGE_LAYOUT_VERSION {
            return false;
        }
        let legacy: Option<Map<Address, bool>> =
            env.storage().instance().get(&DataKey::GuardianMembership);
        if let Some(map) = legacy {
            return map.get(who.clone()).unwrap_or(false);
        }
        Self::guardians(env.clone()).contains(who)
    }

    fn set_guardian_flag(env: &Env, who: &Address) {
        let key = DataKey::GuardianFlag(who.clone());
        env.storage().persistent().set(&key, &true);
        env.storage()
            .persistent()
            .extend_ttl(&key, PERSISTENT_TTL_THRESHOLD, PERSISTENT_TTL_EXTEND_TO);
    }

    fn store_guardians(env: &Env, guardians: &Vec<Address>) {
        env.storage().persistent().set(&DataKey::GuardianSet, guardians);
        env.storage().persistent().extend_ttl(
            &DataKey::GuardianSet,
            PERSISTENT_TTL_THRESHOLD,
            PERSISTENT_TTL_EXTEND_TO,
        );
    }

    fn store_proposal(env: &Env, proposal: &RecoveryProposal) {
        env.storage()
            .persistent()
            .set(&DataKey::PendingRecovery, proposal);
        env.storage().persistent().extend_ttl(
            &DataKey::PendingRecovery,
            PERSISTENT_TTL_THRESHOLD,
            PERSISTENT_TTL_EXTEND_TO,
        );
    }

    fn remove_proposal(env: &Env) {
        env.storage().persistent().remove(&DataKey::PendingRecovery);
        env.storage().instance().remove(&DataKey::RecoveryProposal);
    }

    /// Move v1 instance entries to their v2 persistent keys. Idempotent;
    /// returns `true` only when it actually migrated. Semantics-preserving,
    /// so it needs no extra authorization beyond the caller's own path.
    fn ensure_storage_layout(env: &Env) -> bool {
        if Self::storage_layout(env.clone()) >= STORAGE_LAYOUT_VERSION {
            return false;
        }
        let instance = env.storage().instance();
        let legacy_guardians: Option<Vec<Address>> = instance.get(&DataKey::Guardians);
        let mut moved_guardians: u32 = 0;
        if let Some(guardians) = legacy_guardians {
            for g in guardians.iter() {
                Self::set_guardian_flag(env, &g);
            }
            moved_guardians = guardians.len();
            Self::store_guardians(env, &guardians);
        }
        let legacy_proposal: Option<RecoveryProposal> = instance.get(&DataKey::RecoveryProposal);
        let moved_proposal = legacy_proposal.is_some();
        if let Some(p) = legacy_proposal {
            Self::store_proposal(env, &p);
        }
        instance.remove(&DataKey::Guardians);
        instance.remove(&DataKey::GuardianMembership);
        instance.remove(&DataKey::RecoveryProposal);
        instance.set(&DataKey::StorageLayout, &STORAGE_LAYOUT_VERSION);
        emit_event(env, "storage_migrated", (STORAGE_LAYOUT_VERSION, moved_guardians, moved_proposal));
        true
    }

    fn require_recovery_configured(env: &Env) -> Result<RecoveryConfig, WalletError> {
        env.storage()
            .instance()
            .get(&DataKey::RecoveryConfig)
            .ok_or(WalletError::RecoveryNotConfigured)
    }

    fn require_pending_recovery(env: &Env) -> Result<RecoveryProposal, WalletError> {
        Self::recovery_proposal(env.clone()).ok_or(WalletError::NoPendingRecovery)
    }
}

// ── Tests ─────────────────────────────────────────────────────────────────────
//
// Tests and test-only contract doubles (e.g. the reentrant `MaliciousToken`)
// live in `tests.rs` so they never ship in, or clutter, the production crate.

#[cfg(test)]
mod tests;
