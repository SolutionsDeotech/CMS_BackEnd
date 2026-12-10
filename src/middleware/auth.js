import jwt from 'jsonwebtoken'
import AppError from '../utils/AppError.js'
import store from '../services/store.js'
import User from '../models/User.js'
import Client from '../models/Client.js'
import Role from '../models/Role.js'
import { isDbConnected } from '../config/db.js'

// High-performance in-memory session cache (60s TTL)
// Drastically cuts down redundant MongoDB Atlas network round-trips on every API call
const userSessionCache = new Map()
const USER_CACHE_TTL_MS = 60 * 1000

export const clearUserCache = (userId = null) => {
  if (userId) {
    userSessionCache.delete(String(userId))
  } else {
    userSessionCache.clear()
  }
}

export const verifyToken = async (req, res, next) => {
  let token

  if (
    req.headers.authorization &&
    req.headers.authorization.startsWith('Bearer')
  ) {
    token = req.headers.authorization.split(' ')[1]
  }

  if (!token) {
    return next(new AppError('Authentication required. Please provide a token.', 401))
  }

  try {
    const decoded = jwt.verify(
      token,
      process.env.JWT_SECRET || 'cms_super_secret_jwt_access_key_2026_deotech'
    )

    const cacheKey = String(decoded.id || decoded.email || '')
    const cached = cacheKey ? userSessionCache.get(cacheKey) : null
    let currentUser = null

    if (cached && Date.now() - cached.timestamp < USER_CACHE_TTL_MS) {
      currentUser = cached.user
    } else {
      if (isDbConnected()) {
        if (decoded.id && /^[0-9a-fA-F]{24}$/.test(decoded.id)) {
          currentUser = await User.findById(decoded.id)
        }
        if (!currentUser && (decoded.id || decoded.email)) {
          currentUser = await User.findOne({
            $or: [
              ...(decoded.id ? [{ customId: decoded.id }] : []),
              ...(decoded.email ? [{ email: decoded.email.toLowerCase() }] : []),
            ],
          })
        }
      }

      if (!currentUser) {
        currentUser = store.users.find(
          (u) => String(u._id) === String(decoded.id) || u.customId === decoded.id || u.email === decoded.email
        )
      }

      if (currentUser && cacheKey) {
        userSessionCache.set(cacheKey, { user: currentUser, timestamp: Date.now() })
      }
    }

    if (!currentUser) {
      return next(
        new AppError(
          'Your session is no longer active. Please sign in again.',
          401,
          { code: 'SESSION_USER_NOT_FOUND' }
        )
      )
    }

    if (currentUser.status === 'inactive' || currentUser.status === 'deleted') {
      return next(
        new AppError(
          'Your account has been deactivated or deleted. Please contact your administrator.',
          401,
          { code: 'ACCOUNT_INACTIVE' }
        )
      )
    }

    const isSuperAdminImpersonation = Boolean(decoded?.impersonatedBy)
    if (!isSuperAdminImpersonation && (currentUser.status !== 'active' || currentUser.emailVerified === false)) {
      return next(
        new AppError(
          'Your account is not activated yet. Please click the activation link sent to your email.',
          403,
          { code: 'ACCOUNT_NOT_ACTIVATED' }
        )
      )
    }

    const baseUser = currentUser.toObject ? currentUser.toObject() : { ...currentUser }
    const effectiveUser = isSuperAdminImpersonation
      ? {
          ...baseUser,
          _id: baseUser._id || decoded.id,
          id: baseUser.id || String(baseUser._id || decoded.id || ''),
          isPrimaryAdmin: false,
          role: decoded.role || 'Client Admin',
          userType: decoded.userType || 'Admin',
          clientId: decoded.clientId || baseUser.clientId || '',
          isImpersonated: true,
          impersonatedBy: decoded.impersonatedBy,
        }
      : currentUser

    const clientActiveCheck = await ensureUserClientActive(effectiveUser)
    if (!clientActiveCheck.ok) {
      return next(
        new AppError(
          clientActiveCheck.message,
          401,
          { code: 'CLIENT_ACCOUNT_DELETED' }
        )
      )
    }

    req.user = effectiveUser
    next()
  } catch (err) {
    return next(new AppError('Invalid or expired token', 401))
  }
}

export const optionalAuth = async (req, res, next) => {
  let token
  if (
    req.headers.authorization &&
    req.headers.authorization.startsWith('Bearer')
  ) {
    token = req.headers.authorization.split(' ')[1]
  }

  if (!token) {
    return next()
  }

  try {
    const decoded = jwt.verify(
      token,
      process.env.JWT_SECRET || 'cms_super_secret_jwt_access_key_2026_deotech'
    )
    const cacheKey = String(decoded.id || decoded.email || '')
    const cached = cacheKey ? userSessionCache.get(cacheKey) : null
    let currentUser = null

    if (cached && Date.now() - cached.timestamp < USER_CACHE_TTL_MS) {
      currentUser = cached.user
    } else {
      if (isDbConnected()) {
        if (decoded.id && /^[0-9a-fA-F]{24}$/.test(decoded.id)) {
          currentUser = await User.findById(decoded.id)
        }
        if (!currentUser && (decoded.id || decoded.email)) {
          currentUser = await User.findOne({
            $or: [
              ...(decoded.id ? [{ customId: decoded.id }] : []),
              ...(decoded.email ? [{ email: decoded.email.toLowerCase() }] : []),
            ],
          })
        }
      }
      if (!currentUser) {
        currentUser = store.users.find(
          (u) => String(u._id) === String(decoded.id) || u.customId === decoded.id || u.email === decoded.email
        )
      }
      if (currentUser && cacheKey) {
        userSessionCache.set(cacheKey, { user: currentUser, timestamp: Date.now() })
      }
    }
    if (currentUser) {
      req.user = currentUser
    }
  } catch {
    // Ignore error for optional authentication
  }
  next()
}

export const authorizeRoles = (...roles) => {
  return (req, res, next) => {
    if (!req.user) {
      return next(new AppError('User not authenticated', 401))
    }
    const userRole = req.user.userType || req.user.role
    if (!roles.includes(userRole)) {
      return next(
        new AppError(
          `User role '${userRole}' is not authorized to access this route`,
          403
        )
      )
    }
    next()
  }
}

export const requireAdmin = (req, res, next) => {
  if (!req.user) {
    return next(new AppError('Authentication required. Please sign in.', 401))
  }
  const role = req.user.role || req.user.userType
  const isSuperRole =
    ['Super Admin', 'SuperAdmin'].includes(role) ||
    ['Super Admin', 'SuperAdmin'].includes(req.user.userType)
  const isTenantScopedRole = ['OwnerAdmin', 'Client Admin', 'Content Writer', 'Editor', 'Author'].includes(req.user.role)
  const isUnscopedAdmin =
    !req.user.clientId &&
    !isTenantScopedRole &&
    (role === 'Admin' || req.user.userType === 'Admin')
  const isPrimary = Boolean(req.user.isPrimaryAdmin) || isSuperRole || isUnscopedAdmin

  if (!isPrimary) {
    return next(
      new AppError(
        'Access denied. Only the authorized primary Admin has global access to this resource.',
        403,
        { code: 'GLOBAL_ADMIN_REQUIRED' }
      )
    )
  }
  next()
}

/**
 * Allows Primary Admin, Owner Admin, or Client Admin to manage onboarding and websites
 */
export const requireOnboardingAccess = (req, res, next) => {
  if (!req.user) {
    return next(new AppError('Authentication required. Please sign in.', 401))
  }
  const role = req.user.role || req.user.userType
  const isPrimary = Boolean(req.user.isPrimaryAdmin)
  const isAuthorized =
    isPrimary ||
    ['Admin', 'Super Admin', 'OwnerAdmin', 'Client Admin'].includes(role) ||
    req.user.userType === 'Admin'

  if (!isAuthorized) {
    return next(
      new AppError(
        'Access denied. Administrative privileges are required to configure website onboarding.',
        403,
        { code: 'ADMIN_ACCESS_REQUIRED' }
      )
    )
  }
  next()
}

/**
 * Allows Primary Admin OR Owner Admin (for their own assigned website)
 */
export const isGlobalAdminUser = (user) => {
  if (!user) return false
  if (user.isPrimaryAdmin) return true
  const role = user.role || user.userType
  if (['Super Admin', 'SuperAdmin'].includes(role) || ['Super Admin', 'SuperAdmin'].includes(user.userType)) {
    return true
  }
  return Boolean(!user.clientId && (user.role === 'Admin' || user.userType === 'Admin'))
}

/**
 * Verifies that a non-global user's assigned client has not been deleted or deactivated.
 * - If DB is connected and the assigned client document no longer exists -> rejected.
 * - If the assigned client exists with status === 'inactive' or onboarding.isDeleted === true -> rejected.
 */
export const ensureUserClientActive = async (user) => {
  if (!user || isGlobalAdminUser(user)) return { ok: true }
  const userClientId = String(user.clientId || '').trim()
  if (!userClientId) return { ok: true }

  if (isDbConnected()) {
    const query = [{ customId: userClientId }]
    if (/^[0-9a-fA-F]{24}$/.test(userClientId)) query.push({ _id: userClientId })
    const client = await Client.findOne({ $or: query }).select('status onboarding').lean()
    if (!client) {
      return {
        ok: false,
        message: 'Your organization/website has been deleted. Please contact your administrator.',
      }
    }
    if (client.status === 'inactive' || client.onboarding?.isDeleted === true) {
      return {
        ok: false,
        message: 'Your organization/website has been deactivated or deleted. Please contact your administrator.',
      }
    }
    return { ok: true }
  }

  const memClient = store.clients.find(
    (c) => c.customId === userClientId || c.id === userClientId || String(c._id) === userClientId
  )
  if (memClient && (memClient.status === 'inactive' || memClient.onboarding?.isDeleted === true)) {
    return {
      ok: false,
      message: 'Your organization/website has been deactivated or deleted. Please contact your administrator.',
    }
  }
  return { ok: true }
}

/**
 * Dynamically resolves all client IDs (customId and Mongo _id strings) a user is authorized to access.
 * Returns null for Global/Super Admin (unrestricted), or an array of authorized client ID strings.
 * - Parent Client Admin (OwnerAdmin/Client Admin of a top-level client): own parent client + all its child clients.
 * - Child Client Admin (assigned to a client that has parentClientId): own child client only.
 * - Content Writer / operational roles: own assigned client only.
 */
export const getAuthorizedClientIds = async (user) => {
  if (!user) return []
  if (isGlobalAdminUser(user)) return null

  const userClientId = String(user.clientId || '').trim()
  if (!userClientId) return []

  const role = user.role || user.userType
  const isClientAdminRole = ['OwnerAdmin', 'Client Admin', 'Admin'].includes(role) && user.userType !== 'User'

  if (!isClientAdminRole) {
    return [userClientId]
  }

  const ids = new Set([userClientId])

  if (isDbConnected()) {
    const ownQuery = [{ customId: userClientId }]
    if (/^[0-9a-fA-F]{24}$/.test(userClientId)) ownQuery.push({ _id: userClientId })
    const ownClient = await Client.findOne({ $or: ownQuery }).select('_id customId parentClientId').lean()

    if (ownClient) {
      if (ownClient.customId) ids.add(String(ownClient.customId))
      if (ownClient._id) ids.add(String(ownClient._id))

      // Child client admins do NOT get sibling or parent access
      if (ownClient.parentClientId) {
        return Array.from(ids)
      }

      const parentMatches = [userClientId]
      if (ownClient.customId) parentMatches.push(String(ownClient.customId))
      if (ownClient._id) parentMatches.push(String(ownClient._id))

      const children = await Client.find({ parentClientId: { $in: [...new Set(parentMatches)] } })
        .select('_id customId')
        .lean()
      for (const child of children) {
        if (child.customId) ids.add(String(child.customId))
        if (child._id) ids.add(String(child._id))
      }
    }
    return Array.from(ids)
  }

  const ownClient = store.clients.find((c) => c.customId === userClientId || c.id === userClientId || String(c._id) === userClientId)
  if (ownClient) {
    if (ownClient.customId) ids.add(String(ownClient.customId))
    if (ownClient.id) ids.add(String(ownClient.id))
    if (ownClient._id) ids.add(String(ownClient._id))
    if (ownClient.parentClientId) {
      return Array.from(ids)
    }
  }

  const parentMatchSet = new Set(ids)
  for (const c of store.clients) {
    if (c.parentClientId && parentMatchSet.has(String(c.parentClientId))) {
      if (c.customId) ids.add(String(c.customId))
      if (c.id) ids.add(String(c.id))
      if (c._id) ids.add(String(c._id))
    }
  }
  return Array.from(ids)
}

export const isClientAuthorizedForUser = async (user, targetClientId) => {
  if (!user) return false
  if (isGlobalAdminUser(user)) return true
  const target = String(targetClientId || '').trim()
  if (!target) return false
  const authorizedIds = await getAuthorizedClientIds(user)
  return Array.isArray(authorizedIds) && authorizedIds.includes(target)
}

/**
 * Resolves the target clientId for a request, allowing Parent Client Admins
 * to target any of their authorized child clients while rejecting unauthorized IDs.
 */
export const resolveAuthorizedTargetClientId = async (user, requestedClientId = null) => {
  const reqId = requestedClientId ? String(requestedClientId).trim() : ''
  if (!user) {
    return { allowed: true, clientId: reqId || null }
  }
  if (isGlobalAdminUser(user)) {
    return {
      allowed: true,
      clientId: reqId === 'all' ? null : (reqId || user.clientId || null),
    }
  }
  if (reqId && reqId !== 'all' && reqId !== 'global') {
    const authorizedIds = await getAuthorizedClientIds(user)
    if (authorizedIds.includes(reqId)) {
      return { allowed: true, clientId: reqId }
    }
    return { allowed: false, clientId: null }
  }
  return { allowed: true, clientId: user.clientId || null }
}

async function enforceAgencyTenantScope(req, next) {
  if (isGlobalAdminUser(req.user)) {
    return next()
  }

  const authorizedIds = await getAuthorizedClientIds(req.user)
  req.authorizedClientIds = authorizedIds

  if (req.baseUrl?.endsWith('/clients') && req.params?.id) {
    if (!authorizedIds.includes(String(req.params.id))) {
      return next(new AppError('Forbidden: You are not authorized to access this client.', 403))
    }
  }

  const requestedBodyClient = req.body?.clientId ? String(req.body.clientId).trim() : ''
  const requestedQueryClient = req.query?.clientId ? String(req.query.clientId).trim() : ''

  if (requestedBodyClient && requestedBodyClient !== 'global' && !authorizedIds.includes(requestedBodyClient)) {
    return next(new AppError('Forbidden: You are not authorized to access this client.', 403))
  }
  if (requestedQueryClient && requestedQueryClient !== 'global' && !authorizedIds.includes(requestedQueryClient)) {
    return next(new AppError('Forbidden: You are not authorized to access this client.', 403))
  }

  const userClient = req.user.clientId || ''
  if (userClient) {
    if (req.body && !requestedBodyClient) req.body.clientId = userClient
    if (req.query && !requestedQueryClient) req.query.clientId = userClient
  }

  return next()
}

function enforceAgencyTenantScopeSyncOrAsync(req, next) {
  if (isGlobalAdminUser(req.user)) {
    return next()
  }

  const userClient = req.user.clientId || ''
  const requestedBodyClient = req.body?.clientId ? String(req.body.clientId).trim() : ''
  const requestedQueryClient = req.query?.clientId ? String(req.query.clientId).trim() : ''
  const hasExplicitParamClient = Boolean(req.baseUrl?.endsWith('/clients') && req.params?.id)
  const hasExplicitRequestedClient = Boolean(
    (requestedBodyClient && requestedBodyClient !== 'global') ||
    (requestedQueryClient && requestedQueryClient !== 'global')
  )

  if (!hasExplicitParamClient && !hasExplicitRequestedClient) {
    if (userClient) {
      if (req.body && !requestedBodyClient) req.body.clientId = userClient
      if (req.query && !requestedQueryClient) req.query.clientId = userClient
    }
    return next()
  }

  enforceAgencyTenantScope(req, next).catch(next)
}

export const requireOwnerAdminOrAdmin = (req, res, next) => {
  if (!req.user) {
    return next(new AppError('Authentication required. Please sign in.', 401))
  }
  const role = req.user.role || req.user.userType
  const isPrimaryAdmin = Boolean(req.user.isPrimaryAdmin)
  const isAuthorized =
    isPrimaryAdmin ||
    ['Admin', 'Super Admin', 'SuperAdmin', 'OwnerAdmin', 'Client Admin'].includes(role) ||
    ['Admin', 'Super Admin', 'SuperAdmin'].includes(req.user.userType)

  if (!isAuthorized) {
    return next(
      new AppError(
        'Access denied. Owner Admin or Global Admin privileges required.',
        403,
        { code: 'OWNER_ADMIN_REQUIRED' }
      )
    )
  }

  return enforceAgencyTenantScopeSyncOrAsync(req, next)
}

/**
 * Allows Primary Admin, Owner Admin, or Client Admin
 */
export const requireClientAdminOrHigher = (req, res, next) => {
  if (!req.user) {
    return next(new AppError('Authentication required. Please sign in.', 401))
  }
  const role = req.user.role || req.user.userType
  const isPrimaryAdmin = Boolean(req.user.isPrimaryAdmin)
  const isAuthorized =
    isPrimaryAdmin ||
    ['Admin', 'Super Admin', 'SuperAdmin', 'OwnerAdmin', 'Client Admin'].includes(role) ||
    ['Admin', 'Super Admin', 'SuperAdmin'].includes(req.user.userType)

  if (!isAuthorized) {
    return next(
      new AppError(
        'Access denied. Administrative privileges required for this section.',
        403,
        { code: 'ADMIN_ACCESS_REQUIRED' }
      )
    )
  }

  return enforceAgencyTenantScopeSyncOrAsync(req, next)
}

/**
 * Granular module and action level permission verifier
 */
export const requirePermission = (moduleName, action = 'view') => {
  return async (req, res, next) => {
    if (!req.user) {
      return next(new AppError('Authentication required. Please sign in.', 401))
    }

    // Super Admin has full global access across all modules and actions
    if (req.user.isPrimaryAdmin) {
      return next()
    }

    const roleName = req.user.role || req.user.userType

    // Tenant Admin / OwnerAdmin has full administrative authority within their tenant
    if (['OwnerAdmin', 'Client Admin', 'Admin', 'Super Admin', 'SuperAdmin'].includes(roleName) || ['Admin', 'Super Admin', 'SuperAdmin'].includes(req.user.userType)) {
      return next()
    }

    const MODULE_ALIASES = {
      posts: 'blogPosts',
      media: 'mediaLibrary',
    }
    const aliasName = MODULE_ALIASES[moduleName] || moduleName

    // 1. Check user-level permissions override first
    const userPerms = req.user.permissions || {}
    const modulePerms = userPerms[moduleName] || userPerms[aliasName]
    if (Array.isArray(modulePerms)) {
      if (
        modulePerms.includes(action) ||
        modulePerms.includes('manage') ||
        modulePerms.includes('all') ||
        (action === 'view' && modulePerms.length > 0)
      ) {
        return next()
      }
    }

    // 2. Check role-level permissions from MongoDB or store
    let roleDoc = null
    if (isDbConnected()) {
      try {
        roleDoc = await Role.findOne({
          name: roleName,
          $or: [{ clientId: req.user.clientId }, { clientId: 'global' }],
        })
      } catch (e) {
        // Fallback to store
      }
    }

    if (!roleDoc && store.roles) {
      roleDoc = store.roles.find((r) => r.name?.toLowerCase() === roleName?.toLowerCase())
    }

    if (roleDoc && roleDoc.permissions) {
      const perms =
        roleDoc.permissions[moduleName] ||
        roleDoc.permissions[aliasName] ||
        []
      if (
        perms.includes(action) ||
        perms.includes('manage') ||
        perms.includes('all') ||
        (action === 'view' && perms.length > 0)
      ) {
        return next()
      }
    }

    return next(
      new AppError(
        `Permission denied: You do not have permission to ${action} in ${moduleName}.`,
        403,
        { code: 'PERMISSION_DENIED', module: moduleName, action }
      )
    )
  }
}
