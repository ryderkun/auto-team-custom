const normalized = (value) => String(value || '').trim().toLowerCase();

export function normalizeTeamFlag(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback === true;
  if (typeof value === 'boolean') return value;
  const text = normalized(value);
  if (['true', '1', 'on', 'enabled', 'yes'].includes(text)) return true;
  if (['false', '0', 'off', 'disabled', 'no'].includes(text)) return false;
  return fallback === true;
}

export function isOwnerRoleValue(role) {
  const key = normalized(role).replace(/[\s_]+/g, '-');
  return key === 'owner' || key === 'account-owner';
}

export function originalMotherIdentity(mother = {}) {
  return {
    email: normalized(mother.originalMotherEmail || mother.email),
    userId: String(mother.originalMotherUserId || mother.chatgptUserId || '').trim(),
  };
}

export function memberMatchesOriginalMother(member, identity) {
  if (!member || !identity) return false;
  const email = normalized(member.email || member.verifiedEmail);
  const id = String(member.id || member.userId || '').trim();
  if (identity.email && email && email === identity.email) return true;
  if (identity.userId && id && id === identity.userId) return true;
  return false;
}

export function evaluateOriginalMotherEviction({
  mother,
  members = [],
  children = [],
  seatAvailability = null,
  hasValidTeamJson = () => false,
  tokenExpiresAt = () => 0,
  manual = false,
  requireFullSeats = !manual,
} = {}) {
  if (!mother) return { eligible: false, code: 'mother_not_found', message: '目标 Team 不存在' };
  if (mother.originalMotherEvictedAt) {
    return { eligible: false, code: 'original_mother_already_evicted', message: '原母号已移出并完成管理权交接' };
  }
  if (!manual && normalizeTeamFlag(mother.autoEvictOriginalMother, false) !== true) {
    return { eligible: false, code: 'auto_evict_disabled', message: '未开启拉满自动移出原母号' };
  }
  const activeMembers = (Array.isArray(members) ? members : []).filter((member) => (
    member && typeof member === 'object' && !member.deactivated_time && !member.deactivatedTime
  ));
  if (activeMembers.length <= 1) {
    return { eligible: false, code: 'no_joined_children', message: 'Team 内没有其他已入团小号，不能移出原母号' };
  }
  const identity = originalMotherIdentity(mother);
  if (!identity.email && !identity.userId) {
    return { eligible: false, code: 'original_mother_identity_missing', message: '缺少原母号身份信息' };
  }
  const motherMatches = activeMembers.filter((member) => memberMatchesOriginalMother(member, identity));
  if (motherMatches.length === 0) {
    return { eligible: false, code: 'original_mother_not_found', message: '远端成员列表中未找到原母号' };
  }
  if (motherMatches.length > 1 || !motherMatches[0].id) {
    return { eligible: false, code: 'original_mother_ambiguous', message: '原母号成员身份不唯一或缺少成员 ID' };
  }
  const originalMotherMember = motherMatches[0];
  if (requireFullSeats) {
    if (!seatAvailability || !Number.isFinite(seatAvailability.entitled) || !Number.isFinite(seatAvailability.remaining)) {
      return { eligible: false, code: 'seat_capacity_unavailable', message: '未能确认 Team 席位余量，暂不移出原母号' };
    }
    if (seatAvailability.entitled <= 1 || seatAvailability.remaining > 0) {
      return {
        eligible: false,
        code: 'seats_not_full',
        message: `席位尚未拉满（剩余 ${seatAvailability.remaining} 个空位），暂不移出原母号`,
        seatsRemaining: seatAvailability.remaining,
        seatsEntitled: seatAvailability.entitled,
      };
    }
  }

  const nonOriginalMembers = activeMembers.filter((member) => member !== originalMotherMember);
  if (!nonOriginalMembers.length) {
    return { eligible: false, code: 'no_joined_children', message: 'Team 内没有可接班的已入团小号' };
  }

  const childrenByEmail = new Map();
  for (const child of Array.isArray(children) ? children : []) {
    const key = normalized(child?.email);
    if (!key) continue;
    if (child.status === 'banned' || child.banStatus === 'banned') continue;
    if (!childrenByEmail.has(key)) childrenByEmail.set(key, child);
  }

  const missingOwnerEmails = [];
  const missingJsonEmails = [];
  const readyCandidates = [];

  for (const member of nonOriginalMembers) {
    const email = normalized(member.email || member.verifiedEmail);
    const label = member.email || member.verifiedEmail || member.id || '未知成员';
    if (!isOwnerRoleValue(member.role)) {
      missingOwnerEmails.push(label);
    }
    const child = email ? childrenByEmail.get(email) : null;
    if (!child || !hasValidTeamJson(child)) {
      missingJsonEmails.push(label);
    } else if (isOwnerRoleValue(member.role)) {
      readyCandidates.push({ child, member, expiresAt: Number(tokenExpiresAt(child)) || 0, email });
    }
  }

  if (missingOwnerEmails.length) {
    return {
      eligible: false,
      code: 'children_not_all_owners',
      message: `仍有 ${missingOwnerEmails.length} 个已入团小号尚未设为所有者：${missingOwnerEmails.join('、')}`,
      missingOwnerEmails,
      missingJsonEmails,
    };
  }
  if (missingJsonEmails.length) {
    return {
      eligible: false,
      code: 'children_missing_team_json',
      message: `仍有 ${missingJsonEmails.length} 个已入团小号尚未获取有效 Team JSON：${missingJsonEmails.join('、')}`,
      missingOwnerEmails: [],
      missingJsonEmails,
    };
  }

  readyCandidates.sort((left, right) => (
    right.expiresAt - left.expiresAt || left.email.localeCompare(right.email)
  ));
  const successor = readyCandidates[0];
  return {
    eligible: true,
    code: 'ready',
    originalMotherMember,
    successorChild: successor.child,
    successorMember: successor.member,
    verifiedChildrenCount: nonOriginalMembers.length,
  };
}
