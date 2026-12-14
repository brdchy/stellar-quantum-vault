#![no_std]

use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, token, xdr::ToXdr, Address, Bytes,
    BytesN, Env, Symbol, Vec,
};

const WINDOW_LEDGERS: u32 = 17_280; // ~24 hours at ~5s per ledger

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    RootPk,
    RootNonce,
    Frozen,
    Session(BytesN<32>),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SessionPolicy {
    pub pubkey: BytesN<32>,
    pub max_per_tx: i128,
    pub daily_limit: i128,
    pub spent_in_window: i128,
    pub window_start_ledger: u32,
    pub expiry_ledger: u32,
    pub allowed_targets: Vec<Address>,
    pub tx_count_in_window: u32,
    pub max_tx_per_window: u32,
    pub session_nonce: u64,
    pub revoked: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RootInfo {
    pub root_pk: BytesN<1952>,
    pub root_nonce: u64,
    pub frozen: bool,
}

#[contract]
pub struct QuantumVault;

#[contractimpl]
impl QuantumVault {
    /// Initialize the vault with a post-quantum ML-DSA-65 root public key.
    pub fn init(env: Env, root_pk: BytesN<1952>) {
        if env.storage().instance().has(&DataKey::RootPk) {
            panic!("already initialized");
        }
        env.storage().instance().set(&DataKey::RootPk, &root_pk);
        env.storage().instance().set(&DataKey::RootNonce, &0u64);
        env.storage().instance().set(&DataKey::Frozen, &false);

        env.events()
            .publish((symbol_short!("vault"), symbol_short!("init")), root_pk);
    }

    /// Create a new Ed25519 agent session authorized by an ML-DSA-65 root signature.
    #[allow(clippy::too_many_arguments)]
    pub fn create_session(
        env: Env,
        session_pk: BytesN<32>,
        max_per_tx: i128,
        daily_limit: i128,
        ttl_ledgers: u32,
        allowed_targets: Vec<Address>,
        max_tx_per_window: u32,
        nonce: u64,
        ml_dsa_sig: BytesN<3309>,
    ) {
        Self::require_not_frozen(&env);
        assert!(max_per_tx > 0, "max_per_tx must be positive");
        assert!(daily_limit >= max_per_tx, "daily_limit must be >= max_per_tx");
        assert!(ttl_ledgers > 0, "ttl_ledgers must be positive");
        assert!(max_tx_per_window > 0, "max_tx_per_window must be positive");

        let root_nonce = Self::read_root_nonce(&env);
        assert!(nonce == root_nonce, "invalid root nonce");

        let mut msg = Self::domain_prefix(&env, b"CREATE_SESSION");
        msg.append(&Bytes::from_slice(&env, &session_pk.to_array()));
        msg.append(&Bytes::from_slice(&env, &max_per_tx.to_be_bytes()));
        msg.append(&Bytes::from_slice(&env, &daily_limit.to_be_bytes()));
        msg.append(&Bytes::from_slice(&env, &ttl_ledgers.to_be_bytes()));
        msg.append(&Bytes::from_slice(
            &env,
            &(allowed_targets.len() as u32).to_be_bytes(),
        ));
        for target in allowed_targets.iter() {
            msg.append(&target.to_xdr(&env));
        }
        msg.append(&Bytes::from_slice(&env, &max_tx_per_window.to_be_bytes()));
        msg.append(&Bytes::from_slice(&env, &nonce.to_be_bytes()));

        Self::verify_root_sig(&env, &msg, &ml_dsa_sig);
        Self::increment_root_nonce(&env, root_nonce);

        let current_ledger = env.ledger().sequence();
        let policy = SessionPolicy {
            pubkey: session_pk.clone(),
            max_per_tx,
            daily_limit,
            spent_in_window: 0,
            window_start_ledger: current_ledger,
            expiry_ledger: current_ledger.saturating_add(ttl_ledgers),
            allowed_targets,
            tx_count_in_window: 0,
            max_tx_per_window,
            session_nonce: 0,
            revoked: false,
        };

        env.storage()
            .persistent()
            .set(&DataKey::Session(session_pk.clone()), &policy);

        env.events().publish(
            (symbol_short!("session"), symbol_short!("created")),
            (session_pk, max_per_tx, daily_limit, policy.expiry_ledger),
        );
    }

    /// Execute a token transfer using an Ed25519 session key.
    ///
    /// Returns `true` on success. On policy violation (max_per_tx, daily_limit,
    /// max_tx_per_window, expiry, or non-whitelisted target), sets `revoked = true`,
    /// emits `SessionAutoRevoked`, and returns `false` WITHOUT panicking so the
    /// revocation is committed on-chain.
    pub fn execute_session_transfer(
        env: Env,
        session_pk: BytesN<32>,
        token: Address,
        to: Address,
        amount: i128,
        session_nonce: u64,
        ed25519_sig: BytesN<64>,
    ) -> bool {
        Self::require_not_frozen(&env);

        let key = DataKey::Session(session_pk.clone());
        let mut session: SessionPolicy = env
            .storage()
            .persistent()
            .get(&key)
            .expect("session not found");

        assert!(session_nonce == session.session_nonce, "invalid session nonce");

        let mut msg = Self::domain_prefix(&env, b"TRANSFER");
        msg.append(&Bytes::from_slice(&env, &session_pk.to_array()));
        msg.append(&token.clone().to_xdr(&env));
        msg.append(&to.clone().to_xdr(&env));
        msg.append(&Bytes::from_slice(&env, &amount.to_be_bytes()));
        msg.append(&Bytes::from_slice(&env, &session_nonce.to_be_bytes()));

        env.crypto()
            .ed25519_verify(&session_pk, &msg, &ed25519_sig);

        session.session_nonce = session.session_nonce.saturating_add(1);

        if session.revoked {
            env.storage().persistent().set(&key, &session);
            return false;
        }

        let current_ledger = env.ledger().sequence();
        if current_ledger > session.expiry_ledger {
            return Self::auto_revoke(
                &env,
                &key,
                &mut session,
                symbol_short!("expired"),
                &to,
                amount,
            );
        }

        if current_ledger >= session.window_start_ledger.saturating_add(WINDOW_LEDGERS) {
            session.window_start_ledger = current_ledger;
            session.spent_in_window = 0;
            session.tx_count_in_window = 0;
        }

        if amount <= 0 || amount > session.max_per_tx {
            return Self::auto_revoke(
                &env,
                &key,
                &mut session,
                symbol_short!("max_tx"),
                &to,
                amount,
            );
        }

        if session.spent_in_window.saturating_add(amount) > session.daily_limit {
            return Self::auto_revoke(
                &env,
                &key,
                &mut session,
                symbol_short!("daily_lim"),
                &to,
                amount,
            );
        }

        if session.tx_count_in_window.saturating_add(1) > session.max_tx_per_window {
            return Self::auto_revoke(
                &env,
                &key,
                &mut session,
                symbol_short!("tx_count"),
                &to,
                amount,
            );
        }

        if !session.allowed_targets.contains(&to) {
            return Self::auto_revoke(
                &env,
                &key,
                &mut session,
                symbol_short!("bad_targ"),
                &to,
                amount,
            );
        }

        session.spent_in_window = session.spent_in_window.saturating_add(amount);
        session.tx_count_in_window = session.tx_count_in_window.saturating_add(1);
        env.storage().persistent().set(&key, &session);

        let token_client = token::Client::new(&env, &token);
        token_client.transfer(&env.current_contract_address(), &to, &amount);

        env.events().publish(
            (symbol_short!("session"), symbol_short!("transfer")),
            (session_pk, token, to, amount),
        );

        true
    }

    /// Manually revoke an active session using the ML-DSA-65 root key.
    pub fn revoke_session(
        env: Env,
        session_pk: BytesN<32>,
        nonce: u64,
        ml_dsa_sig: BytesN<3309>,
    ) {
        let root_nonce = Self::read_root_nonce(&env);
        assert!(nonce == root_nonce, "invalid root nonce");

        let mut msg = Self::domain_prefix(&env, b"REVOKE_SESSION");
        msg.append(&Bytes::from_slice(&env, &session_pk.to_array()));
        msg.append(&Bytes::from_slice(&env, &nonce.to_be_bytes()));

        Self::verify_root_sig(&env, &msg, &ml_dsa_sig);
        Self::increment_root_nonce(&env, root_nonce);

        let key = DataKey::Session(session_pk.clone());
        let mut session: SessionPolicy = env
            .storage()
            .persistent()
            .get(&key)
            .expect("session not found");
        session.revoked = true;
        env.storage().persistent().set(&key, &session);

        env.events().publish(
            (symbol_short!("session"), symbol_short!("revoked")),
            session_pk,
        );
    }

    /// Freeze or unfreeze the entire vault using the ML-DSA-65 root key.
    pub fn emergency_freeze(
        env: Env,
        freeze: bool,
        nonce: u64,
        ml_dsa_sig: BytesN<3309>,
    ) {
        let root_nonce = Self::read_root_nonce(&env);
        assert!(nonce == root_nonce, "invalid root nonce");

        let mut msg = Self::domain_prefix(&env, b"EMERGENCY_FREEZE");
        msg.push_back(if freeze { 1u8 } else { 0u8 });
        msg.append(&Bytes::from_slice(&env, &nonce.to_be_bytes()));

        Self::verify_root_sig(&env, &msg, &ml_dsa_sig);
        Self::increment_root_nonce(&env, root_nonce);

        env.storage().instance().set(&DataKey::Frozen, &freeze);

        env.events()
            .publish((symbol_short!("vault"), symbol_short!("freeze")), freeze);
    }

    /// Rotate the ML-DSA-65 root key, authorized by the current root key.
    pub fn rotate_root_key(
        env: Env,
        new_root_pk: BytesN<1952>,
        nonce: u64,
        ml_dsa_sig: BytesN<3309>,
    ) {
        let root_nonce = Self::read_root_nonce(&env);
        assert!(nonce == root_nonce, "invalid root nonce");

        let mut msg = Self::domain_prefix(&env, b"ROTATE_ROOT");
        msg.append(&Bytes::from_slice(&env, &new_root_pk.to_array()));
        msg.append(&Bytes::from_slice(&env, &nonce.to_be_bytes()));

        Self::verify_root_sig(&env, &msg, &ml_dsa_sig);
        Self::increment_root_nonce(&env, root_nonce);

        env.storage().instance().set(&DataKey::RootPk, &new_root_pk);

        env.events().publish(
            (symbol_short!("vault"), symbol_short!("rot_root")),
            new_root_pk,
        );
    }

    /// View a session policy by its Ed25519 public key.
    pub fn get_session(env: Env, session_pk: BytesN<32>) -> Option<SessionPolicy> {
        env.storage().persistent().get(&DataKey::Session(session_pk))
    }

    /// View root key, root nonce, and freeze status.
    pub fn get_root_info(env: Env) -> RootInfo {
        let root_pk: BytesN<1952> = env
            .storage()
            .instance()
            .get(&DataKey::RootPk)
            .expect("not initialized");
        let root_nonce = Self::read_root_nonce(&env);
        let frozen: bool = env
            .storage()
            .instance()
            .get(&DataKey::Frozen)
            .unwrap_or(false);

        RootInfo {
            root_pk,
            root_nonce,
            frozen,
        }
    }

    fn auto_revoke(
        env: &Env,
        key: &DataKey,
        session: &mut SessionPolicy,
        reason: Symbol,
        to: &Address,
        amount: i128,
    ) -> bool {
        session.revoked = true;
        env.storage().persistent().set(key, session);
        env.events().publish(
            (symbol_short!("AutoRev"), session.pubkey.clone()),
            (reason, to.clone(), amount),
        );
        false
    }

    fn domain_prefix(env: &Env, action: &[u8]) -> Bytes {
        let mut msg = Bytes::new(env);
        msg.append(&env.current_contract_address().to_xdr(env));
        msg.append(&Bytes::from_slice(env, &env.ledger().network_id().to_array()));
        msg.append(&Bytes::from_slice(env, action));
        msg
    }

    fn verify_root_sig(env: &Env, msg: &Bytes, ml_dsa_sig: &BytesN<3309>) {
        let root_pk: BytesN<1952> = env
            .storage()
            .instance()
            .get(&DataKey::RootPk)
            .expect("not initialized");
        let context = Bytes::new(env);
        env.crypto()
            .ml_dsa_65_verify(&root_pk, msg, ml_dsa_sig, &context);
    }

    fn read_root_nonce(env: &Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::RootNonce)
            .expect("not initialized")
    }

    fn increment_root_nonce(env: &Env, current: u64) {
        env.storage()
            .instance()
            .set(&DataKey::RootNonce, &current.saturating_add(1));
    }

    fn require_not_frozen(env: &Env) {
        let frozen: bool = env
            .storage()
            .instance()
            .get(&DataKey::Frozen)
            .unwrap_or(false);
        assert!(!frozen, "vault is frozen");
    }
}

#[cfg(test)]
mod test;
