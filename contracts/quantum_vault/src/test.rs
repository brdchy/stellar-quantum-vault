#![cfg(test)]

extern crate std;

use super::*;
use ed25519_dalek::{Signer as EdSigner, SigningKey as EdSigningKey};
use ml_dsa::{Keypair, MlDsa65, Signer as MlSigner, SigningKey as MlSigningKey};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::{Client as TokenClient, StellarAssetClient},
    Address, Bytes, BytesN, Env, Vec,
};
use std::vec::Vec as StdVec;

fn to_std_vec(bytes: &Bytes) -> StdVec<u8> {
    let mut out = std::vec![0u8; bytes.len() as usize];
    bytes.copy_into_slice(&mut out);
    out
}

fn sign_ml_dsa(env: &Env, sk: &MlSigningKey<MlDsa65>, msg: &Bytes) -> BytesN<3309> {
    let raw = to_std_vec(msg);
    let sig = sk.sign(&raw);
    let encoded: [u8; 3309] = sig.encode().into();
    BytesN::from_array(env, &encoded)
}

fn sign_ed25519(env: &Env, sk: &EdSigningKey, msg: &Bytes) -> BytesN<64> {
    let raw = to_std_vec(msg);
    let sig = sk.sign(&raw);
    BytesN::from_array(env, &sig.to_bytes())
}

fn ml_pk_bytes(env: &Env, sk: &MlSigningKey<MlDsa65>) -> BytesN<1952> {
    let encoded: [u8; 1952] = sk.verifying_key().encode().into();
    BytesN::from_array(env, &encoded)
}

fn ed_pk_bytes(env: &Env, sk: &EdSigningKey) -> BytesN<32> {
    BytesN::from_array(env, &sk.verifying_key().to_bytes())
}

fn build_domain_prefix(env: &Env, contract_id: &Address, action: &[u8]) -> Bytes {
    let mut msg = Bytes::new(env);
    msg.append(&contract_id.to_xdr(env));
    msg.append(&Bytes::from_slice(env, &env.ledger().network_id().to_array()));
    msg.append(&Bytes::from_slice(env, action));
    msg
}

fn build_create_session_msg(
    env: &Env,
    contract_id: &Address,
    session_pk: &BytesN<32>,
    max_per_tx: i128,
    daily_limit: i128,
    ttl_ledgers: u32,
    allowed_targets: &Vec<Address>,
    max_tx_per_window: u32,
    nonce: u64,
) -> Bytes {
    let mut msg = build_domain_prefix(env, contract_id, b"CREATE_SESSION");
    msg.append(&Bytes::from_slice(env, &session_pk.to_array()));
    msg.append(&Bytes::from_slice(env, &max_per_tx.to_be_bytes()));
    msg.append(&Bytes::from_slice(env, &daily_limit.to_be_bytes()));
    msg.append(&Bytes::from_slice(env, &ttl_ledgers.to_be_bytes()));
    msg.append(&Bytes::from_slice(
        env,
        &(allowed_targets.len() as u32).to_be_bytes(),
    ));
    for target in allowed_targets.iter() {
        msg.append(&target.to_xdr(env));
    }
    msg.append(&Bytes::from_slice(env, &max_tx_per_window.to_be_bytes()));
    msg.append(&Bytes::from_slice(env, &nonce.to_be_bytes()));
    msg
}

fn build_transfer_msg(
    env: &Env,
    contract_id: &Address,
    session_pk: &BytesN<32>,
    token: &Address,
    to: &Address,
    amount: i128,
    session_nonce: u64,
) -> Bytes {
    let mut msg = build_domain_prefix(env, contract_id, b"TRANSFER");
    msg.append(&Bytes::from_slice(env, &session_pk.to_array()));
    msg.append(&token.to_xdr(env));
    msg.append(&to.to_xdr(env));
    msg.append(&Bytes::from_slice(env, &amount.to_be_bytes()));
    msg.append(&Bytes::from_slice(env, &session_nonce.to_be_bytes()));
    msg
}

struct TestSetup<'a> {
    env: Env,
    contract_id: Address,
    client: QuantumVaultClient<'a>,
    token_id: Address,
    token_client: TokenClient<'a>,
    root_sk: MlSigningKey<MlDsa65>,
    session_sk: EdSigningKey,
    session_pk: BytesN<32>,
    allowed_target: Address,
    attacker_target: Address,
}

fn setup<'a>() -> TestSetup<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| {
        l.sequence_number = 100;
    });

    let contract_id = env.register(QuantumVault, ());
    let client = QuantumVaultClient::new(&env, &contract_id);

    let token_admin = Address::generate(&env);
    let stellar_asset = env.register_stellar_asset_contract_v2(token_admin);
    let token_id = stellar_asset.address();
    let token_sac = StellarAssetClient::new(&env, &token_id);
    let token_client = TokenClient::new(&env, &token_id);
    token_sac.mint(&contract_id, &10_000_000);

    let root_seed = [42u8; 32];
    let root_sk = MlSigningKey::<MlDsa65>::from_seed(&root_seed.into());
    let root_pk = ml_pk_bytes(&env, &root_sk);
    client.init(&root_pk);

    let session_sk = EdSigningKey::from_bytes(&[7u8; 32]);
    let session_pk = ed_pk_bytes(&env, &session_sk);
    let allowed_target = Address::generate(&env);
    let attacker_target = Address::generate(&env);

    TestSetup {
        env,
        contract_id,
        client,
        token_id,
        token_client,
        root_sk,
        session_sk,
        session_pk,
        allowed_target,
        attacker_target,
    }
}

fn create_default_session(s: &TestSetup) {
    let mut allowed = Vec::new(&s.env);
    allowed.push_back(s.allowed_target.clone());

    let msg = build_create_session_msg(
        &s.env,
        &s.contract_id,
        &s.session_pk,
        1_000,
        2_500,
        1_000,
        &allowed,
        5,
        0,
    );
    let sig = sign_ml_dsa(&s.env, &s.root_sk, &msg);
    s.client.create_session(
        &s.session_pk,
        &1_000,
        &2_500,
        &1_000,
        &allowed,
        &5,
        &0,
        &sig,
    );
}

#[test]
fn test_successful_session_transfers() {
    let s = setup();
    create_default_session(&s);

    let msg0 = build_transfer_msg(
        &s.env,
        &s.contract_id,
        &s.session_pk,
        &s.token_id,
        &s.allowed_target,
        600,
        0,
    );
    let sig0 = sign_ed25519(&s.env, &s.session_sk, &msg0);
    let ok0 = s.client.execute_session_transfer(
        &s.session_pk,
        &s.token_id,
        &s.allowed_target,
        &600,
        &0,
        &sig0,
    );
    assert!(ok0);

    let msg1 = build_transfer_msg(
        &s.env,
        &s.contract_id,
        &s.session_pk,
        &s.token_id,
        &s.allowed_target,
        400,
        1,
    );
    let sig1 = sign_ed25519(&s.env, &s.session_sk, &msg1);
    let ok1 = s.client.execute_session_transfer(
        &s.session_pk,
        &s.token_id,
        &s.allowed_target,
        &400,
        &1,
        &sig1,
    );
    assert!(ok1);

    assert_eq!(s.token_client.balance(&s.allowed_target), 1_000);
    let policy = s.client.get_session(&s.session_pk).unwrap();
    assert_eq!(policy.spent_in_window, 1_000);
    assert_eq!(policy.tx_count_in_window, 2);
    assert_eq!(policy.session_nonce, 2);
    assert!(!policy.revoked);
}

#[test]
fn test_exceed_max_per_tx_triggers_auto_revoke_and_blocks_retry() {
    let s = setup();
    create_default_session(&s);

    // Attempt 1,500 (> max_per_tx = 1,000) -> AutoRevoked, returns false
    let msg0 = build_transfer_msg(
        &s.env,
        &s.contract_id,
        &s.session_pk,
        &s.token_id,
        &s.allowed_target,
        1_500,
        0,
    );
    let sig0 = sign_ed25519(&s.env, &s.session_sk, &msg0);
    let ok0 = s.client.execute_session_transfer(
        &s.session_pk,
        &s.token_id,
        &s.allowed_target,
        &1_500,
        &0,
        &sig0,
    );
    assert!(!ok0);
    assert_eq!(s.token_client.balance(&s.allowed_target), 0);

    let policy = s.client.get_session(&s.session_pk).unwrap();
    assert!(policy.revoked);
    assert_eq!(policy.session_nonce, 1);

    // Subsequent legitimate transfer (amount = 100) must also return false
    let msg1 = build_transfer_msg(
        &s.env,
        &s.contract_id,
        &s.session_pk,
        &s.token_id,
        &s.allowed_target,
        100,
        1,
    );
    let sig1 = sign_ed25519(&s.env, &s.session_sk, &msg1);
    let ok1 = s.client.execute_session_transfer(
        &s.session_pk,
        &s.token_id,
        &s.allowed_target,
        &100,
        &1,
        &sig1,
    );
    assert!(!ok1);
    assert_eq!(s.token_client.balance(&s.allowed_target), 0);
}

#[test]
fn test_non_whitelisted_target_triggers_auto_revoke() {
    let s = setup();
    create_default_session(&s);

    let msg0 = build_transfer_msg(
        &s.env,
        &s.contract_id,
        &s.session_pk,
        &s.token_id,
        &s.attacker_target,
        500,
        0,
    );
    let sig0 = sign_ed25519(&s.env, &s.session_sk, &msg0);
    let ok0 = s.client.execute_session_transfer(
        &s.session_pk,
        &s.token_id,
        &s.attacker_target,
        &500,
        &0,
        &sig0,
    );
    assert!(!ok0);
    assert_eq!(s.token_client.balance(&s.attacker_target), 0);
    assert!(s.client.get_session(&s.session_pk).unwrap().revoked);
}

#[test]
fn test_daily_limit_triggers_auto_revoke() {
    let s = setup();
    create_default_session(&s);

    for i in 0u64..2 {
        let msg = build_transfer_msg(
            &s.env,
            &s.contract_id,
            &s.session_pk,
            &s.token_id,
            &s.allowed_target,
            1_000,
            i,
        );
        let sig = sign_ed25519(&s.env, &s.session_sk, &msg);
        assert!(s.client.execute_session_transfer(
            &s.session_pk,
            &s.token_id,
            &s.allowed_target,
            &1_000,
            &i,
            &sig,
        ));
    }

    // 3rd tx of 600 pushes total to 2,600 > daily_limit 2,500
    let msg2 = build_transfer_msg(
        &s.env,
        &s.contract_id,
        &s.session_pk,
        &s.token_id,
        &s.allowed_target,
        600,
        2,
    );
    let sig2 = sign_ed25519(&s.env, &s.session_sk, &msg2);
    let ok2 = s.client.execute_session_transfer(
        &s.session_pk,
        &s.token_id,
        &s.allowed_target,
        &600,
        &2,
        &sig2,
    );
    assert!(!ok2);
    assert_eq!(s.token_client.balance(&s.allowed_target), 2_000);
    assert!(s.client.get_session(&s.session_pk).unwrap().revoked);
}

#[test]
fn test_root_key_rotation_and_manual_revoke() {
    let s = setup();
    create_default_session(&s); // root_nonce becomes 1

    // Rotate root key using nonce = 1
    let new_seed = [99u8; 32];
    let new_root_sk = MlSigningKey::<MlDsa65>::from_seed(&new_seed.into());
    let new_root_pk = ml_pk_bytes(&s.env, &new_root_sk);

    let mut rot_msg = build_domain_prefix(&s.env, &s.contract_id, b"ROTATE_ROOT");
    rot_msg.append(&Bytes::from_slice(&s.env, &new_root_pk.to_array()));
    rot_msg.append(&Bytes::from_slice(&s.env, &1u64.to_be_bytes()));
    let rot_sig = sign_ml_dsa(&s.env, &s.root_sk, &rot_msg);

    s.client.rotate_root_key(&new_root_pk, &1, &rot_sig);

    let info = s.client.get_root_info();
    assert_eq!(info.root_pk, new_root_pk);
    assert_eq!(info.root_nonce, 2);

    // Revoke session using NEW root key with nonce = 2
    let mut rev_msg = build_domain_prefix(&s.env, &s.contract_id, b"REVOKE_SESSION");
    rev_msg.append(&Bytes::from_slice(&s.env, &s.session_pk.to_array()));
    rev_msg.append(&Bytes::from_slice(&s.env, &2u64.to_be_bytes()));
    let rev_sig = sign_ml_dsa(&s.env, &new_root_sk, &rev_msg);

    s.client.revoke_session(&s.session_pk, &2, &rev_sig);
    assert!(s.client.get_session(&s.session_pk).unwrap().revoked);
}

#[test]
fn test_emergency_freeze() {
    let s = setup();
    create_default_session(&s); // root_nonce becomes 1

    let mut freeze_msg = build_domain_prefix(&s.env, &s.contract_id, b"EMERGENCY_FREEZE");
    freeze_msg.push_back(1u8);
    freeze_msg.append(&Bytes::from_slice(&s.env, &1u64.to_be_bytes()));
    let freeze_sig = sign_ml_dsa(&s.env, &s.root_sk, &freeze_msg);

    s.client.emergency_freeze(&true, &1, &freeze_sig);
    assert!(s.client.get_root_info().frozen);

    let mut unfreeze_msg = build_domain_prefix(&s.env, &s.contract_id, b"EMERGENCY_FREEZE");
    unfreeze_msg.push_back(0u8);
    unfreeze_msg.append(&Bytes::from_slice(&s.env, &2u64.to_be_bytes()));
    let unfreeze_sig = sign_ml_dsa(&s.env, &s.root_sk, &unfreeze_msg);

    s.client.emergency_freeze(&false, &2, &unfreeze_sig);
    assert!(!s.client.get_root_info().frozen);
}
