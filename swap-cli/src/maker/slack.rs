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

use serde::Serialize;

use crate::params::Gates;

/// Seconds of slack required before the maker's reveal cutoff, above the profile's minimum reveal window `W_A_min`.
pub const MAKER_DEADLINE_SLACK_S: u64 = 1_800;
/// Parano1d blocks of slack required above the minimum lock-by margin (about 30 minutes at 30 s a block).
pub const MAKER_LOCK_BY_SLACK_BLOCKS: u64 = 60;

/// The slack a take must leave. [`SlackPolicy::default`] is the shipped policy; tests may pass other numbers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SlackPolicy {
    pub deadline_slack_s: u64,
    pub lock_by_slack_blocks: u64,
}

impl Default for SlackPolicy {
    fn default() -> Self {
        SlackPolicy {
            deadline_slack_s: MAKER_DEADLINE_SLACK_S,
            lock_by_slack_blocks: MAKER_LOCK_BY_SLACK_BLOCKS,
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

/// Judges the swap a take would create at Parano1d height `h_now` and unix time `now`.
pub fn check_take_slack(
    g: &Gates,
    h_now: u64,
    now: u64,
    policy: SlackPolicy,
) -> Result<TakeWindow, SlackRefusal> {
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::params::{AUTH_BOUNDARIES, PRODUCTION, REHEARSAL, SEPOLIA, TRIAL_START_HEIGHT};

    const NOW: u64 = 1_800_000_000;

    fn tip() -> u64 {
        // well past the trial start and every authorization boundary
        TRIAL_START_HEIGHT + 100_000
    }

    #[test]
    fn production_passes_with_its_margins() {
        let w = check_take_slack(&PRODUCTION, tip(), NOW, SlackPolicy::default())
            .expect("production leaves the slack");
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
    fn the_window_is_the_swap_file_s_and_t_reveal_is_the_upper_bound_the_taker_picks_under() {
        let h = tip();
        let w = check_take_slack(&PRODUCTION, h, NOW, SlackPolicy::default()).unwrap();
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
    fn sepolia_and_rehearsal_windows_are_too_short_for_the_shipped_slack() {
        let e = check_take_slack(&SEPOLIA, tip(), NOW, SlackPolicy::default()).unwrap_err();
        assert_eq!(e.code, "lock_by_slack");
        let w = e.window.expect("window");
        assert_eq!(
            (w.lock_by_blocks, w.lock_by_blocks_needed),
            (92, 5 + 19 + 20 + 60)
        );
        assert_eq!(
            (w.reveal_cutoff_s, w.reveal_cutoff_s_needed),
            (3_400, 3_360 + 1_800)
        );
        // with no lock-by slack, Sepolia still fails the deadline slack
        let e2 = check_take_slack(
            &SEPOLIA,
            tip(),
            NOW,
            SlackPolicy {
                lock_by_slack_blocks: 0,
                ..SlackPolicy::default()
            },
        )
        .unwrap_err();
        assert_eq!(e2.code, "deadline_slack");
        assert!(check_take_slack(&REHEARSAL, tip(), NOW, SlackPolicy::default()).is_err());
    }

    #[test]
    fn the_policy_is_a_parameter() {
        let none = SlackPolicy {
            deadline_slack_s: 0,
            lock_by_slack_blocks: 0,
        };
        let w = check_take_slack(&SEPOLIA, tip(), NOW, none).expect("no slack asked");
        assert_eq!(w.reveal_cutoff_s, 3_400);
        // production with more slack than it has
        let big = SlackPolicy {
            deadline_slack_s: 2_141,
            lock_by_slack_blocks: 0,
        };
        assert_eq!(
            check_take_slack(&PRODUCTION, tip(), NOW, big)
                .unwrap_err()
                .code,
            "deadline_slack"
        );
        let edge = SlackPolicy {
            deadline_slack_s: 2_140,
            lock_by_slack_blocks: 108,
        };
        assert!(
            check_take_slack(&PRODUCTION, tip(), NOW, edge).is_ok(),
            "exactly the margin passes"
        );
        let over = SlackPolicy {
            deadline_slack_s: 0,
            lock_by_slack_blocks: 109,
        };
        assert_eq!(
            check_take_slack(&PRODUCTION, tip(), NOW, over)
                .unwrap_err()
                .code,
            "lock_by_slack"
        );
    }

    #[test]
    fn i5_refuses_a_window_over_an_authorization_boundary_and_before_the_trial_start() {
        let b = *AUTH_BOUNDARIES.last().expect("a boundary");
        // a creation height just below the boundary puts it inside [H_create, D + B_post]
        let e = check_take_slack(
            &PRODUCTION,
            b.saturating_sub(5),
            NOW,
            SlackPolicy::default(),
        )
        .unwrap_err();
        assert_eq!(e.code, "auth_boundary");
        let e2 = check_take_slack(
            &PRODUCTION,
            TRIAL_START_HEIGHT - 1,
            NOW,
            SlackPolicy::default(),
        )
        .unwrap_err();
        assert_eq!(e2.code, "auth_boundary");
    }
}
