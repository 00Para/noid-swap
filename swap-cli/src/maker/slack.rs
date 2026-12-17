//! v0.8.0 P1 deadline slack (`T_slack`): the maker accepts a take only when the swap it would create leaves room to spare.
//!
//! In P1 the maker sells NOID: it is Alice. After a take it creates the swap itself at the Parano1d tip (`H_create = tip`, so
//! `D = H_create + D_offset`), funds the NOID side, the taker (Bob) locks the Ethereum side by his lock-by height, and the maker
//! must claim before its reveal cutoff `T_reveal - M_A`. A laptop that sleeps, or a node that lags, eats into those margins, so
//! before a take is accepted, the swap window it would get must clear the protocol's own minimums by:
//!
//! - [`MAKER_LOCK_BY_SLACK_BLOCKS`] blocks above the minimum lock-by margin: `lock_by(D, W_A_min) - H_create` must be at least
//!   `B_fund + B_final + B_bob` (Alice's funding included and final, then Bob's whole lock window) plus the slack;
//! - [`MAKER_DEADLINE_SLACK_S`] seconds before the reveal cutoff: `T_reveal - M_A - now >= W_A_min + MAKER_DEADLINE_SLACK_S`, with
//!   `T_reveal` the latest reveal time the swap's deadline allows at this height and time (`T_max`, (I1)). This reading is a
//!   choice: the `T_reveal` the taker will actually pick when he locks is `min(t_lock + W_A, T_max)` (`Gates::choose_t_reveal`),
//!   and with `T_reveal = now + W_A` the formula reads `W_A - M_A >= W_A_min + slack`, which no shipped profile meets
//!   (production: `W_A - M_A == W_A_min`), so every take would be declined;
//! - and (I5) at creation: no owner-authorization boundary inside `[H_create, D + B_post]`.
//!
//! A take that fails any of them is declined as `closed` by the caller: never a halt, never a panic. Only Ethereum profiles are
//! answered (P1); any other chain is refused.
//!
//! The slack depends on the profile and nothing else ([`SlackPolicy::for_profile`]): there is no flag, environment variable or
//! parameter that changes it. Mainnet always uses [`MAKER_DEADLINE_SLACK_S`] / [`MAKER_LOCK_BY_SLACK_BLOCKS`]. The test networks
//! (`sepolia`, `rehearsal`) have shorter swap windows, so they get their own, smaller numbers, chosen to fit inside the room their
//! windows leave (constant per profile: the deadline and `T_max` both move with the tip and the clock):
//!
//! | profile    | room before the reveal cutoff | room above the lock-by minimum | slack            |
//! |------------|-------------------------------|--------------------------------|------------------|
//! | production | 2,140 s                       | 108 blocks                     | 1,800 s, 60 blocks |
//! | sepolia    | 40 s                          | 48 blocks                      | 30 s, 10 blocks  |
//! | rehearsal  | 880 s                         | 15 blocks                      | 300 s, 10 blocks |

use serde::Serialize;

use crate::params::{Gates, ProfileName};
use crate::sol_params::{SolGates, SolProfileName};

/// Seconds of slack required before the maker's reveal cutoff, above the profile's minimum reveal window `W_A_min`.
pub const MAKER_DEADLINE_SLACK_S: u64 = 1_800;
/// Parano1d blocks of slack required above the minimum lock-by margin (about 30 minutes at 30 s a block).
pub const MAKER_LOCK_BY_SLACK_BLOCKS: u64 = 60;
/// Test network only (`sepolia`): its reveal cutoff is 40 s above `W_A_min`, so the deadline slack must stay under that.
pub const SEPOLIA_DEADLINE_SLACK_S: u64 = 30;
/// Test network only (`sepolia`).
pub const SEPOLIA_LOCK_BY_SLACK_BLOCKS: u64 = 10;
/// Test network only (`rehearsal`, the local chain 31337).
pub const REHEARSAL_DEADLINE_SLACK_S: u64 = 300;
/// Test network only (`rehearsal`): its lock-by height is 15 blocks above the minimum, so the lock-by slack must stay under that.
pub const REHEARSAL_LOCK_BY_SLACK_BLOCKS: u64 = 10;

/// Solana mainnet lock-by slack (`SOL_MAINNET` leaves 53 blocks above `B_fund + B_final + B_bob`).
pub const SOL_MAINNET_LOCK_BY_SLACK_BLOCKS: u64 = 30;
/// Solana devnet slack (`SOL_DEVNET` leaves 960 s before reveal cutoff and 19 blocks above lock-by minimum).
pub const SOL_DEVNET_DEADLINE_SLACK_S: u64 = 300;
pub const SOL_DEVNET_LOCK_BY_SLACK_BLOCKS: u64 = 10;
/// Solana rehearsal slack.
pub const SOL_REHEARSAL_DEADLINE_SLACK_S: u64 = 60;
pub const SOL_REHEARSAL_LOCK_BY_SLACK_BLOCKS: u64 = 5;

/// The slack a take must leave.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct SlackPolicy {
    pub deadline_slack_s: u64,
    pub lock_by_slack_blocks: u64,
}

impl SlackPolicy {
    /// The mainnet policy: the only one an Ethereum/L2 mainnet profile is ever judged by.
    pub const MAINNET: SlackPolicy = SlackPolicy {
        deadline_slack_s: MAKER_DEADLINE_SLACK_S,
        lock_by_slack_blocks: MAKER_LOCK_BY_SLACK_BLOCKS,
    };

    /// The Solana mainnet policy (`1_800 s` reveal slack, `30 blocks` lock-by slack).
    pub const SOL_MAINNET: SlackPolicy = SlackPolicy {
        deadline_slack_s: MAKER_DEADLINE_SLACK_S,
        lock_by_slack_blocks: SOL_MAINNET_LOCK_BY_SLACK_BLOCKS,
    };

    /// The policy of `profile`. Only the two Ethereum test networks have their own; every other profile (mainnet, L2s, and any profile
    /// this release does not list) gets [`SlackPolicy::MAINNET`].
    pub const fn for_profile(profile: ProfileName) -> SlackPolicy {
        match profile {
            ProfileName::Sepolia => SlackPolicy {
                deadline_slack_s: SEPOLIA_DEADLINE_SLACK_S,
                lock_by_slack_blocks: SEPOLIA_LOCK_BY_SLACK_BLOCKS,
            },
            ProfileName::Rehearsal => SlackPolicy {
                deadline_slack_s: REHEARSAL_DEADLINE_SLACK_S,
                lock_by_slack_blocks: REHEARSAL_LOCK_BY_SLACK_BLOCKS,
            },
            _ => SlackPolicy::MAINNET,
        }
    }

    /// The policy of a Solana profile (`SolMainnet` always uses [`SlackPolicy::SOL_MAINNET`]).
    pub const fn for_sol_profile(profile: SolProfileName) -> SlackPolicy {
        match profile {
            SolProfileName::SolDevnet => SlackPolicy {
                deadline_slack_s: SOL_DEVNET_DEADLINE_SLACK_S,
                lock_by_slack_blocks: SOL_DEVNET_LOCK_BY_SLACK_BLOCKS,
            },
            SolProfileName::SolRehearsal => SlackPolicy {
                deadline_slack_s: SOL_REHEARSAL_DEADLINE_SLACK_S,
                lock_by_slack_blocks: SOL_REHEARSAL_LOCK_BY_SLACK_BLOCKS,
            },
            SolProfileName::SolMainnet => SlackPolicy::SOL_MAINNET,
        }
    }
}

/// The swap window a take would get, and the margins it was judged by.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct TakeWindow {
    pub h_create: u64,
    pub d: u64,
    /// Bob's last lock height with the minimum reveal window.
    pub lock_by: u64,
    /// `lock_by - H_create`.
    pub lock_by_blocks: u64,
    /// `B_fund + B_final + B_bob + lock_by_slack_blocks`.
    pub lock_by_blocks_needed: u64,
    pub now: u64,
    /// `T_max`: the latest `T_reveal` the deadline allows at `H_create`, `now`.
    pub t_reveal_max: u64,
    /// `T_max - M_A`.
    pub reveal_cutoff: u64,
    /// `reveal_cutoff - now`.
    pub reveal_cutoff_s: u64,
    /// `W_A_min + deadline_slack_s`.
    pub reveal_cutoff_s_needed: u64,
}

/// Why a take was refused: a stable code and a sentence.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SlackRefusal {
    pub code: &'static str,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window: Option<TakeWindow>,
}

fn refuse(code: &'static str, reason: String, window: Option<TakeWindow>) -> SlackRefusal {
    SlackRefusal {
        code,
        reason,
        window,
    }
}

/// Judges the swap a take would create at Parano1d height `h_now` and unix time `now`, with the profile's own slack
/// ([`SlackPolicy::for_profile`]). Returns the policy it judged by with the answer.
pub fn check_take_slack(
    g: &Gates,
    h_now: u64,
    now: u64,
) -> (SlackPolicy, Result<TakeWindow, SlackRefusal>) {
    let policy = SlackPolicy::for_profile(g.name);
    (policy, judge(g, h_now, now, policy))
}

/// The judgement itself. A mainnet profile is refused any policy but [`SlackPolicy::MAINNET`], so no code path can weaken it.
fn judge(g: &Gates, h_now: u64, now: u64, policy: SlackPolicy) -> Result<TakeWindow, SlackRefusal> {
    if g.name.is_mainnet() && policy != SlackPolicy::MAINNET {
        return Err(refuse(
            "policy_refused",
            format!(
                "{}: mainnet takes are judged only by the mainnet slack ({MAKER_DEADLINE_SLACK_S} s, {MAKER_LOCK_BY_SLACK_BLOCKS} blocks)",
                g.name
            ),
            None,
        ));
    }
    let h_create = h_now;
    let d = g.alice_deadline_eth(h_create).map_err(|e| {
        refuse(
            "no_window",
            format!("the deadline cannot be computed: {e}"),
            None,
        )
    })?;
    // (I5) at creation: no authorization boundary inside the swap's window, and not before the trial start
    g.check_i5_create(h_create, d).map_err(|e| {
        refuse(
            "auth_boundary",
            format!("(I5) the swap would straddle an authorization boundary: {e}"),
            None,
        )
    })?;
    let lock_by = g.bob_lock_by_min_window(d);
    let lock_by_blocks = lock_by.saturating_sub(h_create);
    let lock_by_blocks_needed = g
        .b_fund
        .saturating_add(g.b_final)
        .saturating_add(g.b_bob)
        .saturating_add(policy.lock_by_slack_blocks);
    let t_reveal_max = g
        .t_max_eth(d, h_create, now)
        .map_err(|e| refuse("no_window", format!("no reveal window: {e}"), None))?;
    let reveal_cutoff = g.reveal_cutoff(t_reveal_max);
    let reveal_cutoff_s = reveal_cutoff.saturating_sub(now);
    let reveal_cutoff_s_needed = g.w_a_min_s.saturating_add(policy.deadline_slack_s);
    let window = TakeWindow {
        h_create,
        d,
        lock_by,
        lock_by_blocks,
        lock_by_blocks_needed,
        now,
        t_reveal_max,
        reveal_cutoff,
        reveal_cutoff_s,
        reveal_cutoff_s_needed,
    };
    if lock_by_blocks < lock_by_blocks_needed {
        return Err(refuse(
            "lock_by_slack",
            format!(
                "the taker's lock-by height is {lock_by_blocks} blocks away; {lock_by_blocks_needed} are needed (B_fund + B_final + B_bob + {} blocks of slack)",
                policy.lock_by_slack_blocks
            ),
            Some(window),
        ));
    }
    if reveal_cutoff_s < reveal_cutoff_s_needed {
        return Err(refuse(
            "deadline_slack",
            format!(
                "the reveal cutoff is {reveal_cutoff_s} s away; {reveal_cutoff_s_needed} s are needed (W_A_min {} s + {} s of slack)",
                g.w_a_min_s, policy.deadline_slack_s
            ),
            Some(window),
        ));
    }
    Ok(window)
}

/// Judges the Solana swap a take would create at Parano1d height `h_now` and unix time `now`, with the profile's own slack
/// ([`SlackPolicy::for_sol_profile`]).
pub fn check_sol_take_slack(
    g: &SolGates,
    h_now: u64,
    now: u64,
) -> (SlackPolicy, Result<TakeWindow, SlackRefusal>) {
    let policy = SlackPolicy::for_sol_profile(g.name);
    (policy, judge_sol(g, h_now, now, policy))
}

fn judge_sol(
    g: &SolGates,
    h_now: u64,
    now: u64,
    policy: SlackPolicy,
) -> Result<TakeWindow, SlackRefusal> {
    if g.name == SolProfileName::SolMainnet && policy != SlackPolicy::SOL_MAINNET {
        return Err(refuse(
            "policy_refused",
            format!(
                "{}: mainnet takes are judged only by the Solana mainnet slack ({MAKER_DEADLINE_SLACK_S} s, {SOL_MAINNET_LOCK_BY_SLACK_BLOCKS} blocks)",
                g.name
            ),
            None,
        ));
    }
    let h_create = h_now;
    let d = g.alice_deadline(h_create).map_err(|e| {
        refuse(
            "no_window",
            format!("the deadline cannot be computed: {e}"),
            None,
        )
    })?;
    g.check_i5_create(h_create, d).map_err(|e| {
        refuse(
            "auth_boundary",
            format!("(I5) the swap would straddle an authorization boundary: {e}"),
            None,
        )
    })?;
    let lock_by = g.lock_by_height(d, g.w_a_min_s);
    let lock_by_blocks = lock_by.saturating_sub(h_create);
    let lock_by_blocks_needed = g
        .b_fund
        .saturating_add(g.b_final)
        .saturating_add(g.b_bob)
        .saturating_add(policy.lock_by_slack_blocks);
    let available_blocks = d.saturating_sub(h_create);
    let b_post = g.b_post();
    if available_blocks <= b_post {
        return Err(refuse(
            "no_window",
            "no reveal window: deadline leaves no blocks after B_post".to_string(),
            None,
        ));
    }
    let budget_s = (available_blocks - b_post)
        .saturating_mul(g.tau_fast_s)
        .saturating_sub(g.delta_detect_s)
        .saturating_sub(g.two_p_auth_s);
    let t_reveal_max = now.checked_add(budget_s).ok_or_else(|| {
        refuse(
            "no_window",
            "no reveal window: timestamp overflow".to_string(),
            None,
        )
    })?;
    let reveal_cutoff = t_reveal_max.saturating_sub(g.m_a_s);
    let reveal_cutoff_s = reveal_cutoff.saturating_sub(now);
    let reveal_cutoff_s_needed = g.w_a_min_s.saturating_add(policy.deadline_slack_s);
    let window = TakeWindow {
        h_create,
        d,
        lock_by,
        lock_by_blocks,
        lock_by_blocks_needed,
        now,
        t_reveal_max,
        reveal_cutoff,
        reveal_cutoff_s,
        reveal_cutoff_s_needed,
    };
    if lock_by_blocks < lock_by_blocks_needed {
        return Err(refuse(
            "lock_by_slack",
            format!(
                "the taker's lock-by height is {lock_by_blocks} blocks away; {lock_by_blocks_needed} are needed (B_fund + B_final + B_bob + {} blocks of slack)",
                policy.lock_by_slack_blocks
            ),
            Some(window),
        ));
    }
    if reveal_cutoff_s < reveal_cutoff_s_needed {
        return Err(refuse(
            "deadline_slack",
            format!(
                "the reveal cutoff is {reveal_cutoff_s} s away; {reveal_cutoff_s_needed} s are needed (W_A_min {} s + {} s of slack)",
                g.w_a_min_s, policy.deadline_slack_s
            ),
            Some(window),
        ));
    }
    Ok(window)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::params::{AUTH_BOUNDARIES, PRODUCTION, REHEARSAL, SEPOLIA, TRIAL_START_HEIGHT};

    const NOW: u64 = 1_800_000_000;

    fn tip() -> u64 {
        // well past the trial start and every authorization boundary
        TRIAL_START_HEIGHT + 100_000
    }

    fn check(g: &Gates) -> Result<TakeWindow, SlackRefusal> {
        let (policy, r) = check_take_slack(g, tip(), NOW);
        assert_eq!(policy, SlackPolicy::for_profile(g.name));
        r
    }

    #[test]
    fn production_passes_with_its_margins() {
        let w = check(&PRODUCTION).expect("production leaves the slack");
        assert_eq!(w.d, tip() + 738);
        assert_eq!(w.lock_by_blocks, 197);
        assert_eq!(
            w.lock_by_blocks_needed,
            10 + 19 + 60 + MAKER_LOCK_BY_SLACK_BLOCKS
        );
        assert_eq!(w.t_reveal_max - NOW, 9_340);
        assert_eq!(w.reveal_cutoff_s, 7_540);
        assert_eq!(w.reveal_cutoff_s_needed, 5_400 + MAKER_DEADLINE_SLACK_S);
    }

    #[test]
    fn mainnet_is_locked_to_the_mainnet_slack() {
        assert_eq!(
            SlackPolicy::MAINNET,
            SlackPolicy {
                deadline_slack_s: 1_800,
                lock_by_slack_blocks: 60
            }
        );
        for p in ProfileName::ALL {
            if p.is_mainnet() {
                assert_eq!(SlackPolicy::for_profile(*p), SlackPolicy::MAINNET, "{p}");
            }
        }
        // profiles with no test policy of their own (the L2 test networks, P2+) also get the mainnet numbers
        assert_eq!(
            SlackPolicy::for_profile(ProfileName::BaseSepolia),
            SlackPolicy::MAINNET
        );
        // a weaker policy, or a stronger one, or the test networks' own, is refused on a mainnet profile
        for policy in [
            SlackPolicy::for_profile(ProfileName::Sepolia),
            SlackPolicy::for_profile(ProfileName::Rehearsal),
            SlackPolicy {
                deadline_slack_s: 0,
                lock_by_slack_blocks: 0,
            },
            SlackPolicy {
                deadline_slack_s: 1_801,
                lock_by_slack_blocks: 60,
            },
        ] {
            let e = judge(&PRODUCTION, tip(), NOW, policy).unwrap_err();
            assert_eq!(e.code, "policy_refused", "{policy:?}");
            assert!(e.window.is_none());
        }
        assert!(judge(&PRODUCTION, tip(), NOW, SlackPolicy::MAINNET).is_ok());
    }

    #[test]
    fn each_ethereum_profile_passes_under_its_own_policy() {
        let s = check(&SEPOLIA).expect("sepolia leaves its own slack");
        assert_eq!(
            (s.lock_by_blocks, s.lock_by_blocks_needed),
            (92, 5 + 19 + 20 + 10)
        );
        assert_eq!(
            (s.reveal_cutoff_s, s.reveal_cutoff_s_needed),
            (3_400, 3_360 + 30)
        );
        let r = check(&REHEARSAL).expect("rehearsal leaves its own slack");
        assert_eq!(
            (r.lock_by_blocks, r.lock_by_blocks_needed),
            (59, 5 + 19 + 20 + 10)
        );
        assert_eq!(
            (r.reveal_cutoff_s, r.reveal_cutoff_s_needed),
            (1_360, 480 + 300)
        );
        // the room each test policy fits inside: one more second or block than the room refuses every take
        for (g, room_s, room_blocks) in [(&SEPOLIA, 40, 48), (&REHEARSAL, 880, 15)] {
            let own = SlackPolicy::for_profile(g.name);
            assert!(
                own.deadline_slack_s < room_s && own.lock_by_slack_blocks < room_blocks,
                "{}",
                g.name
            );
            let at = SlackPolicy {
                deadline_slack_s: room_s,
                lock_by_slack_blocks: room_blocks,
            };
            assert!(
                judge(g, tip(), NOW, at).is_ok(),
                "{}: exactly the room passes",
                g.name
            );
            let over_s = SlackPolicy {
                deadline_slack_s: room_s + 1,
                ..at
            };
            assert_eq!(
                judge(g, tip(), NOW, over_s).unwrap_err().code,
                "deadline_slack"
            );
            let over_b = SlackPolicy {
                lock_by_slack_blocks: room_blocks + 1,
                ..at
            };
            assert_eq!(
                judge(g, tip(), NOW, over_b).unwrap_err().code,
                "lock_by_slack"
            );
        }
        // the owner's example of 300 s would refuse every Sepolia take
        let e = judge(
            &SEPOLIA,
            tip(),
            NOW,
            SlackPolicy {
                deadline_slack_s: 300,
                lock_by_slack_blocks: 10,
            },
        )
        .unwrap_err();
        assert_eq!(e.code, "deadline_slack");
        // and the mainnet numbers refuse both test networks
        assert!(judge(&SEPOLIA, tip(), NOW, SlackPolicy::MAINNET).is_err());
        assert!(judge(&REHEARSAL, tip(), NOW, SlackPolicy::MAINNET).is_err());
    }

    #[test]
    fn the_window_is_the_swap_file_s_and_t_reveal_is_the_upper_bound_the_taker_picks_under() {
        let h = tip();
        let w = check(&PRODUCTION).unwrap();
        // the same D the swap file gets at creation (`swapfile.rs`: `alice_deadline_eth(h_create)`)
        assert_eq!(w.d, PRODUCTION.alice_deadline_eth(h).unwrap());
        assert_eq!(w.lock_by, PRODUCTION.bob_lock_by_min_window(w.d));
        assert_eq!(w.t_reveal_max, PRODUCTION.t_max_eth(w.d, h, NOW).unwrap());
        // the taker's own choice, at a lock right after the take, is never later than the bound measured here
        let picked = PRODUCTION.choose_t_reveal(w.d, h, NOW, h).unwrap();
        assert!(picked <= w.t_reveal_max);
        assert_eq!(picked, NOW + PRODUCTION.w_a_s);
        // measured against the picked T_reveal the formula could never pass in production: W_A - M_A == W_A_min
        assert_eq!(PRODUCTION.w_a_s - PRODUCTION.m_a_s, PRODUCTION.w_a_min_s);
        assert!(
            PRODUCTION.reveal_cutoff(picked) - NOW < PRODUCTION.w_a_min_s + MAKER_DEADLINE_SLACK_S
        );
    }

    #[test]
    fn i5_refuses_a_window_over_an_authorization_boundary_and_before_the_trial_start() {
        let b = *AUTH_BOUNDARIES.last().expect("a boundary");
        // a creation height just below the boundary puts it inside [H_create, D + B_post]
        let e = check_take_slack(&PRODUCTION, b.saturating_sub(5), NOW)
            .1
            .unwrap_err();
        assert_eq!(e.code, "auth_boundary");
        let e2 = check_take_slack(&PRODUCTION, TRIAL_START_HEIGHT - 1, NOW)
            .1
            .unwrap_err();
        assert_eq!(e2.code, "auth_boundary");
    }

    #[test]
    fn l2_and_solana_profiles_pass_slack_and_mainnet_refuses_weakening() {
        use crate::params::{ARBITRUM, ARBITRUM_SEPOLIA, BASE, BASE_SEPOLIA};
        use crate::sol_params::{SOL_DEVNET, SOL_MAINNET, SOL_REHEARSAL};

        for g in [&BASE, &BASE_SEPOLIA, &ARBITRUM, &ARBITRUM_SEPOLIA] {
            let (pol, res) = check_take_slack(g, tip(), NOW);
            assert_eq!(pol, SlackPolicy::MAINNET, "{} uses mainnet slack", g.name);
            assert!(res.is_ok(), "{} should pass slack: {:?}", g.name, res);
        }

        let (sol_main_pol, sol_main_res) = check_sol_take_slack(&SOL_MAINNET, tip(), NOW);
        assert_eq!(sol_main_pol, SlackPolicy::SOL_MAINNET);
        assert!(sol_main_res.is_ok(), "SOL_MAINNET should pass: {:?}", sol_main_res);

        let weak = SlackPolicy { deadline_slack_s: 60, lock_by_slack_blocks: 5 };
        assert_eq!(judge_sol(&SOL_MAINNET, tip(), NOW, weak).unwrap_err().code, "policy_refused");

        for g in [&SOL_DEVNET, &SOL_REHEARSAL] {
            let (_, res) = check_sol_take_slack(g, tip(), NOW);
            assert!(res.is_ok(), "{} should pass: {:?}", g.name, res);
        }
    }
}
