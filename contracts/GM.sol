// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title GM on Base
/// @notice Say GM onchain, once per UTC day. Tracks daily streaks,
///         per-user totals, and global totals.
/// @dev Deliberately minimal and auditable:
///      - Holds no funds: no payable functions, no receive/fallback,
///        no withdraw, no admin/owner, no upgradeability.
///      - The only state-changing function is `gm()`, which touches
///        only the caller's own record and global counters.
///      - No external calls, so no reentrancy surface.
///      Days are UTC days: day = block.timestamp / 1 days.
contract GMOnBase {
    struct User {
        uint64 lastDay; // UTC day number of the last GM (0 = never)
        uint64 streak; // current consecutive-day streak
        uint64 total; // lifetime GM count
    }

    mapping(address => User) private _users;

    uint256 public totalGMs;
    uint256 public totalUsers;

    /// @notice Emitted on every successful GM.
    /// @param user The address that said GM.
    /// @param streak The user's streak after this GM.
    /// @param total The user's lifetime GM total after this GM.
    /// @param timestamp Block timestamp of the GM.
    event GM(address indexed user, uint64 streak, uint64 total, uint256 timestamp);

    error AlreadyGMedToday();

    /// @notice Say GM for today (UTC). Reverts if you already did today.
    function gm() external {
        uint64 today = uint64(block.timestamp / 1 days);
        User storage user = _users[msg.sender];

        if (user.lastDay == today) revert AlreadyGMedToday();

        if (user.lastDay == 0) {
            totalUsers += 1;
            user.streak = 1;
        } else if (user.lastDay == today - 1) {
            user.streak += 1;
        } else {
            user.streak = 1;
        }

        user.lastDay = today;
        user.total += 1;
        totalGMs += 1;

        emit GM(msg.sender, user.streak, user.total, block.timestamp);
    }

    /// @notice Whether `user` has already said GM today (UTC).
    function hasGMedToday(address user) external view returns (bool) {
        return _users[user].lastDay == uint64(block.timestamp / 1 days);
    }

    /// @notice Current streak of `user`. A streak counts as current if the
    ///         last GM was today or yesterday (it can still be extended
    ///         today); otherwise it has lapsed and this returns 0.
    function getStreak(address user) external view returns (uint64) {
        User storage u = _users[user];
        if (u.lastDay == 0) return 0;
        uint64 today = uint64(block.timestamp / 1 days);
        if (u.lastDay == today || u.lastDay == today - 1) return u.streak;
        return 0;
    }

    /// @notice Full stats for one user.
    /// @return lastDay UTC day number of their last GM (0 = never).
    /// @return streak Current streak (0 if lapsed, see getStreak).
    /// @return total Lifetime GM count.
    function userStats(address user)
        external
        view
        returns (uint64 lastDay, uint64 streak, uint64 total)
    {
        User storage u = _users[user];
        lastDay = u.lastDay;
        total = u.total;
        if (u.lastDay == 0) {
            streak = 0;
        } else {
            uint64 today = uint64(block.timestamp / 1 days);
            streak = (u.lastDay == today || u.lastDay == today - 1) ? u.streak : 0;
        }
    }

    /// @notice Global counters.
    /// @return gms Total GMs ever recorded.
    /// @return users Total unique addresses that have ever GMed.
    function globalStats() external view returns (uint256 gms, uint256 users) {
        return (totalGMs, totalUsers);
    }
}
