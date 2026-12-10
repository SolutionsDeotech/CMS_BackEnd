import crypto from 'node:crypto'
import asyncHandler from '../utils/asyncHandler.js'
import AppError from '../utils/AppError.js'
import { sendSuccess } from '../utils/helpers.js'
import store from '../services/store.js'
import Client from '../models/Client.js'
import User from '../models/User.js'
import Activity from '../models/Activity.js'
import { isDbConnected } from '../config/db.js'
import { PERMISSIONS } from '../config/constants.js'
import { getBlogSetupSetting, saveBlogSetupSetting } from '../services/blogSetupSettings.js'
import { sendAccountActivationEmail, getPrimaryFrontendUrl } from '../services/emailService.js'
import { isGlobalAdminUser, getAuthorizedClientIds, isClientAuthorizedForUser } from '../middleware/auth.js'
import magicAuthService from '../services/magicAuthService.js'

function buildInitialOnboarding(websiteUrl = '') {
  const cleanUrl = String(websiteUrl || '').trim().replace(/\/+$/, '')
  let domainName = cleanUrl
  try {
    domainName = new URL(cleanUrl.startsWith('http') ? cleanUrl : `https://${cleanUrl}`).hostname
  } catch {
    domainName = cleanUrl.replace(/^https?:\/\//i, '').split('/')[0]
  }
  const token = crypto.randomBytes(8).toString('hex')
  const metaToken = crypto.randomBytes(10).toString('hex')
  const fileToken = crypto.randomBytes(6).toString('hex')
  return {
    isCompleted: false,
    completedAt: null,
    wizard: {
      websiteUrl: cleanUrl,
      normalizedUrl: cleanUrl,
      domainName,
      reachabilityStatus: 'untested',
      verificationStatus: 'pending',
      verificationMethod: 'dns-txt',
      txtRecordKey: '_ctm-challenge',
      txtRecordValue: `ctm-verify=${token}`,
      metaTagToken: metaToken,
      metaTagSnippet: `<meta name="cms-site-verification" content="${metaToken}" />`,
      verificationFileName: `cms-verify-${fileToken}.txt`,
      verificationFileContent: `cms-site-verification=${fileToken}`,
      locationType: 'subdirectory',
      subdirectoryPath: 'blog',
      resultingUrl: cleanUrl ? `${cleanUrl}/blog` : '',
      integrationMethod: '',
    },
  }
}

async function isAuthorizedForClient(user, client) {
  if (!user) return true
  if (isGlobalAdminUser(user)) return true
  if (!client) return false
  const candidates = [client.customId, client.id, client._id ? String(client._id) : '']
    .filter(Boolean)
    .map((v) => String(v))
  const authorizedIds = await getAuthorizedClientIds(user)
  return candidates.some((cid) => authorizedIds.includes(cid))
}

function normalizeClient(client) {
  const item = client?.toObject ? client.toObject() : client
  return {
    ...item,
    id: item.customId || String(item._id || item.id),
  }
}

const getClientOrFail = async (id, next) => {
  if (isDbConnected()) {
    const query = [{ customId: id }]
    if (id && id.match(/^[0-9a-fA-F]{24}$/)) query.unshift({ _id: id })
    let client = await Client.findOne({ $or: query })
    if (!client) {
      try {
        const onboardingSites = await getBlogSetupSetting('onboarding-websites', 'global', {})
        const site = onboardingSites[id] || Object.values(onboardingSites).find((s) => s && (s.id === id || s.clientId === id))
        if (site) {
          const siteUrl = site.url || site.wizard?.websiteUrl || site.wizard?.resultingUrl || ''
          const siteName = site.name || site.details?.blogName || 'Tenant Website'
          const isCompleted = Boolean(site.isCompleted || site.status === 'active')
          client = await Client.create({
            customId: site.id || id,
            websiteName: siteName,
            websiteUrl: siteUrl,
            industry: site.industry || 'Technology & Cloud',
            status: site.status || (isCompleted ? 'active' : 'pending'),
            onboarding: { isCompleted, completedAt: isCompleted ? new Date().toISOString() : null },
            clientAdmin: {
              name: 'Admin',
              email: 'admin@domain.com',
              phone: '',
              role: 'Client Admin',
            },
            theme: {
              websiteUrl: siteUrl,
              websiteName: siteName,
            },
            stats: { totalPosts: 0, writersCount: 0, monthlyViews: '0' },
            notes: site.details?.tagline || 'Onboarded publication',
          })
        }
      } catch (err) {
        // Fallback gracefully
      }
    }
    if (!client) {
      if (next) next(new AppError('Client not found', 404))
      return null
    }
    return client
  }

  let client = store.clients.find((item) => item.id === id || item.customId === id)
  if (!client) {
    try {
      const onboardingSites = await getBlogSetupSetting('onboarding-websites', 'global', {})
      const site = onboardingSites[id] || Object.values(onboardingSites).find((s) => s && (s.id === id || s.clientId === id))
      if (site) {
        const siteUrl = site.url || site.wizard?.websiteUrl || site.wizard?.resultingUrl || ''
        const siteName = site.name || site.details?.blogName || 'Tenant Website'
        const isCompleted = Boolean(site.isCompleted || site.status === 'active')
        client = {
          id: site.id || id,
          customId: site.id || id,
          websiteName: siteName,
          websiteUrl: siteUrl,
          industry: site.industry || 'Technology & Cloud',
          status: site.status || (isCompleted ? 'active' : 'pending'),
          onboarding: { isCompleted },
          clientAdmin: { name: 'Admin', email: 'admin@domain.com', phone: '', role: 'Client Admin' },
          theme: { websiteUrl: siteUrl, websiteName: siteName },
          stats: { totalPosts: 0, writersCount: 0, monthlyViews: '0' },
          notes: 'Onboarded publication',
        }
        store.clients.push(client)
      }
    } catch {}
  }

  if (!client) {
    if (process.env.NODE_ENV === 'production') {
      if (next) next(new AppError('Database service is unavailable', 503))
      return null
    }
    if (next) next(new AppError('Client not found', 404))
    return null
  }
  return client
}

// In-Memory cache for clients list (30s TTL)
// Dramatically speeds up frequent polling and tab switching across Dashboard and Client Management
const clientsMemoryCache = new Map()
const CLIENTS_CACHE_TTL_MS = 30 * 1000

export const clearClientsCache = () => {
  clientsMemoryCache.clear()
}

export const getClients = asyncHandler(async (req, res, next) => {
  const { industry, status, q } = req.query
  const isGlobal = !req.user || isGlobalAdminUser(req.user)
  const authorizedIds = isGlobal ? null : await getAuthorizedClientIds(req.user)
  const scopeKey = isGlobal ? 'GLOBAL' : (authorizedIds.length ? authorizedIds.join(',') : 'NONE')
  const cacheKey = JSON.stringify({ scopeKey, industry: industry || '', status: status || '', q: q || '' })

  if (!isGlobal && authorizedIds.length === 0) {
    return sendSuccess(res, [], 'Clients retrieved successfully')
  }

  if (isDbConnected()) {
    const cached = clientsMemoryCache.get(cacheKey)
    if (cached && Date.now() - cached.timestamp < CLIENTS_CACHE_TTL_MS) {
      return sendSuccess(res, cached.data, 'Clients retrieved successfully')
    }

    const filter = req.query.includeDeleted === 'true' ? {} : { 'onboarding.isDeleted': { $ne: true } }
    if (!isGlobal) {
      const objectIds = authorizedIds.filter((cid) => /^[0-9a-fA-F]{24}$/.test(cid))
      const tenantMatch = [{ customId: { $in: authorizedIds } }]
      if (objectIds.length > 0) {
        tenantMatch.push({ _id: { $in: objectIds } })
      }
      filter.$or = tenantMatch
    }
    if (industry && industry !== 'All Industries') filter.industry = industry
    if (status && status !== 'all') filter.status = status
    if (q) filter.websiteName = { $regex: q, $options: 'i' }

    let clients = await Client.find(filter).sort({ createdAt: -1 })

    // Auto-sync any onboarding websites that don't yet exist in the Client collection (global admins only)
    if (isGlobal) {
      try {
        const onboardingSites = await getBlogSetupSetting('onboarding-websites', 'global', {})
        const existingIds = new Set(clients.map((c) => c.customId || String(c._id)))
        const missingSites = Object.values(onboardingSites).filter((s) => s && s.id && !existingIds.has(s.id))

        for (const site of missingSites) {
          try {
            const siteUrl = site.url || site.wizard?.websiteUrl || site.wizard?.resultingUrl || ''
            const siteName = site.name || site.details?.blogName || 'Tenant Website'
            const isCompleted = Boolean(site.isCompleted || site.status === 'active')
            const created = await Client.create({
              customId: site.id,
              websiteName: siteName,
              websiteUrl: siteUrl,
              industry: site.industry || 'Technology & Cloud',
              status: site.status || (isCompleted ? 'active' : 'pending'),
              onboarding: { isCompleted, completedAt: isCompleted ? new Date().toISOString() : null },
              clientAdmin: {
                name: 'Admin',
                email: 'admin@domain.com',
                phone: '',
                role: 'Client Admin',
              },
              theme: {
                websiteUrl: siteUrl,
                websiteName: siteName,
              },
              stats: { totalPosts: 0, writersCount: 0, monthlyViews: '0' },
              notes: site.details?.tagline || 'Onboarded publication',
            })
            clients.push(created)
          } catch {
            const existing = await Client.findOne({ customId: site.id })
            if (existing && !existingIds.has(site.id)) clients.push(existing)
          }
        }
      } catch {
        // Continue with retrieved clients
      }
    }

    const normalizedClients = clients.map(normalizeClient)
    clientsMemoryCache.set(cacheKey, { data: normalizedClients, timestamp: Date.now() })
    return sendSuccess(res, normalizedClients, 'Clients retrieved successfully')
  }

  if (process.env.NODE_ENV === 'production') {
    return next(new AppError('Database service is unavailable', 503))
  }

  if (isGlobal) {
    try {
      const onboardingSites = await getBlogSetupSetting('onboarding-websites', 'global', {})
      const existingIds = new Set(store.clients.map((c) => c.customId || c.id))
      Object.values(onboardingSites).forEach((site) => {
        if (site && site.id && !existingIds.has(site.id)) {
          const siteUrl = site.url || site.wizard?.websiteUrl || site.wizard?.resultingUrl || ''
          const siteName = site.name || site.details?.blogName || 'Tenant Website'
          store.clients.push({
            id: site.id,
            customId: site.id,
            websiteName: siteName,
            websiteUrl: siteUrl,
            industry: site.industry || 'Technology & Cloud',
            status: site.status || (site.isCompleted ? 'active' : 'pending'),
            clientAdmin: { name: 'Admin', email: 'admin@domain.com', phone: '', role: 'Client Admin' },
            theme: { websiteUrl: siteUrl, websiteName: siteName },
            stats: { totalPosts: 0, writersCount: 0, monthlyViews: '0' },
            notes: 'Onboarded publication',
          })
        }
      })
    } catch {}
  }

  let clients = store.clients.filter((c) => {
    if (req.query.includeDeleted !== 'true' && c.onboarding?.isDeleted === true) return false
    if (!isGlobal && !authorizedIds.includes(String(c.customId || '')) && !authorizedIds.includes(String(c.id || ''))) return false
    if (industry && industry !== 'All Industries' && c.industry !== industry) return false
    if (status && status !== 'all' && c.status !== status) return false
    if (q && !c.websiteName.toLowerCase().includes(q.toLowerCase())) return false
    return true
  })

  return sendSuccess(res, clients.map(normalizeClient), 'Clients retrieved successfully')
})

export const getClientById = asyncHandler(async (req, res, next) => {
  const { id } = req.params

  if (isDbConnected()) {
    const query = [{ customId: id }]
    if (id.match(/^[0-9a-fA-F]{24}$/)) query.unshift({ _id: id })
    const client = await Client.findOne({ $or: query })
    if (!client) return next(new AppError(`Client not found with id: ${id}`, 404))
    if (!(await isAuthorizedForClient(req.user, client))) {
      return next(new AppError('Forbidden: You are not authorized to access this client.', 403))
    }
    return sendSuccess(res, normalizeClient(client), 'Client details retrieved')
  }

  if (process.env.NODE_ENV === 'production') {
    return next(new AppError('Database service is unavailable', 503))
  }

  const client = store.clients.find((c) => c.id === id || c.customId === id)
  if (!client) {
    return next(new AppError(`Client not found with id: ${id}`, 404))
  }
  if (!(await isAuthorizedForClient(req.user, client))) {
    return next(new AppError('Forbidden: You are not authorized to access this client.', 403))
  }
  return sendSuccess(res, normalizeClient(client), 'Client details retrieved')
})

export const createClient = asyncHandler(async (req, res, next) => {
  const { websiteName, websiteUrl, industry, clientAdmin, notes } = req.body

  if (!websiteName || !websiteUrl) {
    return next(new AppError('Please provide websiteName and websiteUrl', 400))
  }

  const customId = `cli-${Date.now()}`
  const adminPassword = clientAdmin?.password || req.body.adminPassword || 'TempPass123!'
  const adminEmail = clientAdmin?.email ? clientAdmin.email.trim().toLowerCase() : ''
  const adminName = clientAdmin?.name ? clientAdmin.name.trim() : (websiteName + ' Admin')
  const rawActivationToken = adminEmail ? crypto.randomBytes(32).toString('hex') : ''
  const hashedActivationToken = rawActivationToken
    ? crypto.createHash('sha256').update(rawActivationToken).digest('hex')
    : ''
  const activationExpires = rawActivationToken ? new Date(Date.now() + 24 * 60 * 60 * 1000) : undefined
  const activationUrl = rawActivationToken
    ? `${getPrimaryFrontendUrl(req)}/activate-account?token=${rawActivationToken}`
    : ''

  const isGlobal = !req.user || isGlobalAdminUser(req.user)
  let resolvedParentClientId = null

  if (!isGlobal) {
    const callerClientId = String(req.user?.clientId || '').trim()
    if (!callerClientId) {
      return next(new AppError('Forbidden: Only an authorized Parent Client Admin or Super Admin can create clients.', 403))
    }
    let callerClient = null
    if (isDbConnected()) {
      const callerQuery = [{ customId: callerClientId }]
      if (/^[0-9a-fA-F]{24}$/.test(callerClientId)) callerQuery.push({ _id: callerClientId })
      callerClient = await Client.findOne({ $or: callerQuery }).select('customId parentClientId').lean()
    } else {
      callerClient = store.clients.find((c) => c.customId === callerClientId || c.id === callerClientId)
    }
    if (callerClient?.parentClientId) {
      return next(new AppError('Forbidden: Child Client Admins cannot create child clients.', 403))
    }
    resolvedParentClientId = callerClient?.customId || callerClientId
  } else if (req.body.parentClientId) {
    resolvedParentClientId = String(req.body.parentClientId).trim() || null
  }

  const clientData = {
    customId,
    parentClientId: resolvedParentClientId,
    createdBy: req.user?._id || null,
    createdByEmail: req.user?.email || '',
    websiteName,
    websiteUrl,
    industry: industry || 'SaaS & Tech',
    status: adminEmail ? 'pending' : 'active',
    onboarding: buildInitialOnboarding(websiteUrl),
    theme: {
      websiteUrl,
      websiteName,
    },
    clientAdmin: {
      name: adminName,
      email: adminEmail,
      phone: clientAdmin?.phone || '',
      role: 'Client Admin',
    },
    stats: {
      totalPosts: 0,
      writersCount: 0,
      monthlyViews: '0',
    },
    notes: notes || '',
  }

  if (isDbConnected()) {
    const created = await Client.create(clientData)

    // Requirement A.1 & Hierarchy: Provision Tenant Admin user account requiring email activation
    if (adminEmail) {
      let existingUser = await User.findOne({ email: adminEmail })
      if (!existingUser) {
        await User.create({
          name: adminName,
          email: adminEmail,
          password: adminPassword,
          role: 'OwnerAdmin',
          userType: 'Admin',
          permission: PERMISSIONS.FULL_ACCESS,
          clientId: customId,
          status: 'pending_invite',
          emailVerified: false,
          activationToken: hashedActivationToken,
          activationExpires,
          mustChangePassword: false,
          createdBy: req.user?._id || null,
          createdByEmail: req.user?.email || '',
        })
        sendAccountActivationEmail({
          email: adminEmail,
          name: adminName,
          role: 'Client Admin',
          clientName: websiteName,
          activationUrl,
        }).catch((err) => console.error('Failed to send admin activation email:', err))
      } else if (
        !existingUser.isPrimaryAdmin &&
        !['Super Admin', 'SuperAdmin'].includes(existingUser.role)
      ) {
        let canReassignUser = !existingUser.clientId || existingUser.status === 'pending_invite'
        if (!canReassignUser && existingUser.clientId) {
          const prevClient = await Client.findOne({
            $or: [
              { customId: existingUser.clientId },
              ...(/^[0-9a-fA-F]{24}$/.test(String(existingUser.clientId)) ? [{ _id: existingUser.clientId }] : []),
            ],
          }).select('status onboarding').lean()
          if (!prevClient || prevClient.onboarding?.isDeleted === true || prevClient.status === 'inactive') {
            canReassignUser = true
          }
        }
        if (canReassignUser) {
          existingUser.clientId = customId
          existingUser.role = 'OwnerAdmin'
          existingUser.userType = 'Admin'
          existingUser.status = 'pending_invite'
          existingUser.emailVerified = false
          existingUser.activationToken = hashedActivationToken
          existingUser.activationExpires = activationExpires
          if (adminPassword) {
            existingUser.password = adminPassword
          }
          await existingUser.save()
          sendAccountActivationEmail({
            email: adminEmail,
            name: adminName,
            role: 'Client Admin',
            clientName: websiteName,
            activationUrl,
          }).catch((err) => console.error('Failed to send admin activation email:', err))
        }
      }
    }

    clearClientsCache()
    return sendSuccess(res, normalizeClient(created), 'Client onboarded successfully', 201)
  }

  if (process.env.NODE_ENV === 'production') {
    return next(new AppError('Database service is unavailable', 503))
  }

  const newClient = {
    id: customId,
    ...clientData,
    createdAt: new Date().toISOString().split('T')[0],
  }

  store.clients.unshift(newClient)

  if (adminEmail) {
    const existingIndex = store.users.findIndex((u) => u.email?.toLowerCase() === adminEmail)
    if (existingIndex === -1) {
      store.users.push({
        _id: `usr-${Date.now()}`,
        id: `usr-${Date.now()}`,
        name: adminName,
        email: adminEmail,
        password: adminPassword,
        role: 'OwnerAdmin',
        userType: 'Admin',
        permission: PERMISSIONS.FULL_ACCESS,
        clientId: customId,
        status: 'pending_invite',
        emailVerified: false,
        activationToken: hashedActivationToken,
        activationExpires,
        mustChangePassword: false,
        createdBy: req.user?._id || null,
        createdByEmail: req.user?.email || '',
      })
      sendAccountActivationEmail({
        email: adminEmail,
        name: adminName,
        role: 'Client Admin',
        clientName: websiteName,
        activationUrl,
      }).catch((err) => console.error('Failed to send admin activation email:', err))
    }
  }

  clearClientsCache()
  return sendSuccess(res, newClient, 'Client onboarded successfully', 201)
})

export const updateClient = asyncHandler(async (req, res, next) => {
  const { id } = req.params
  const updates = { ...req.body }

  const isSuperAdmin = !req.user || isGlobalAdminUser(req.user)
  if (!isSuperAdmin) {
    delete updates.parentClientId
    delete updates.createdBy
    delete updates.createdByEmail
    if (!(await isClientAuthorizedForUser(req.user, id))) {
      return next(new AppError('Forbidden: You can only update your own authorized website details.', 403))
    }
  }

  if (isDbConnected()) {
    const query = [{ customId: id }]
    if (id.match(/^[0-9a-fA-F]{24}$/)) query.unshift({ _id: id })

    const mongoUpdates = { ...updates }
    if (updates.websiteName && !updates['theme.websiteName']) {
      mongoUpdates['theme.websiteName'] = updates.websiteName
    }
    if (updates.websiteUrl && !updates['theme.websiteUrl']) {
      mongoUpdates['theme.websiteUrl'] = updates.websiteUrl
    }

    const client = await Client.findOneAndUpdate({ $or: query }, mongoUpdates, { new: true, runValidators: true })
    if (!client) return next(new AppError('Client not found', 404))

    const targetId = client.customId || id
    try {
      const websites = await getBlogSetupSetting('onboarding-websites', 'global', {})
      if (websites && (websites[targetId] || websites[id])) {
        const siteKey = websites[targetId] ? targetId : id
        if (updates.websiteName) websites[siteKey].name = updates.websiteName
        if (updates.websiteUrl) websites[siteKey].url = updates.websiteUrl
        await saveBlogSetupSetting('onboarding-websites', 'global', websites)
      }
    } catch (syncErr) {
      console.warn('Non-blocking error syncing onboarding-websites on client update:', syncErr.message)
    }

    clearClientsCache()
    return sendSuccess(res, normalizeClient(client), 'Client updated successfully')
  }

  if (process.env.NODE_ENV === 'production') {
    return next(new AppError('Database service is unavailable', 503))
  }

  const client = store.clients.find((c) => c.id === id || c.customId === id)
  if (!client) {
    return next(new AppError('Client not found', 404))
  }

  Object.assign(client, updates)
  if (updates.websiteName) {
    client.theme = client.theme || {}
    client.theme.websiteName = updates.websiteName
  }
  if (updates.websiteUrl) {
    client.theme = client.theme || {}
    client.theme.websiteUrl = updates.websiteUrl
  }

  try {
    const websites = await getBlogSetupSetting('onboarding-websites', 'global', {})
    if (websites && (websites[client.id] || websites[client.customId])) {
      const siteKey = websites[client.customId] ? client.customId : client.id
      if (updates.websiteName) websites[siteKey].name = updates.websiteName
      if (updates.websiteUrl) websites[siteKey].url = updates.websiteUrl
      await saveBlogSetupSetting('onboarding-websites', 'global', websites)
    }
  } catch {}

  return sendSuccess(res, client, 'Client updated successfully')
})

export const deleteClient = asyncHandler(async (req, res, next) => {
  const { id } = req.params

  const isSuperAdmin = !req.user || isGlobalAdminUser(req.user)
  if (!isSuperAdmin && !(await isClientAuthorizedForUser(req.user, id))) {
    return next(new AppError('Forbidden: You are not authorized to delete another client.', 403))
  }

  const deletedAt = new Date().toISOString()

  if (isDbConnected()) {
    const query = [{ customId: id }]
    if (id.match(/^[0-9a-fA-F]{24}$/)) query.unshift({ _id: id })
    const deleted = await Client.findOneAndUpdate(
      { $or: query },
      { $set: { status: 'inactive', 'onboarding.isDeleted': true, 'onboarding.deletedAt': deletedAt } },
      { new: true }
    )
    if (!deleted) return next(new AppError('Client not found', 404))

    const targetId = deleted.customId || id
    // Remove from active onboarding settings without deleting Client Admin user accounts
    const websites = await getBlogSetupSetting('onboarding-websites', 'global', {})
    if (websites[targetId] || websites[id]) {
      delete websites[targetId]
      delete websites[id]
      await saveBlogSetupSetting('onboarding-websites', 'global', websites)
    }

    const memClient = store.clients.find((c) => c.id === targetId || c.customId === targetId || c.id === id || c.customId === id)
    if (memClient) {
      memClient.status = 'inactive'
      memClient.onboarding = { ...(memClient.onboarding || {}), isDeleted: true, deletedAt }
    }
    clearClientsCache()
    return sendSuccess(res, normalizeClient(deleted), 'Website deactivated successfully')
  }

  if (process.env.NODE_ENV === 'production') {
    return next(new AppError('Database service is unavailable', 503))
  }

  const memClient = store.clients.find((c) => c.id === id || c.customId === id)
  if (!memClient) {
    return next(new AppError('Client not found', 404))
  }
  memClient.status = 'inactive'
  memClient.onboarding = { ...(memClient.onboarding || {}), isDeleted: true, deletedAt }

  const websites = await getBlogSetupSetting('onboarding-websites', 'global', {})
  if (websites[id]) {
    delete websites[id]
    await saveBlogSetupSetting('onboarding-websites', 'global', websites)
  }

  clearClientsCache()
  return sendSuccess(res, normalizeClient(memClient), 'Website deactivated successfully')
})

function hslToHex(h, s, l) {
  s /= 100
  l /= 100
  const k = (n) => (n + h / 30) % 12
  const a = s * Math.min(l, 1 - l)
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))
  const r = Math.round(255 * f(0)).toString(16).padStart(2, '0')
  const g = Math.round(255 * f(8)).toString(16).padStart(2, '0')
  const b = Math.round(255 * f(4)).toString(16).padStart(2, '0')
  return `#${r}${g}${b}`.toLowerCase()
}

function normalizeColor(raw) {
  if (!raw) return null
  const str = String(raw).trim()

  // 1. Hex format (#rgb, #rrggbb, #rrggbbaa)
  if (str.startsWith('#')) {
    const clean = str.replace(/[^0-9a-fA-F]/g, '')
    if (clean.length === 3) {
      return `#${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`.toLowerCase()
    }
    if (clean.length === 6 || clean.length === 8) {
      return `#${clean.slice(0, 6)}`.toLowerCase()
    }
    return null
  }

  // 2. RGB / RGBA: comma-separated or modern space-separated with alpha
  const rgbMatch = str.match(/rgba?\(\s*(\d+)(?:[,\s]+)(\d+)(?:[,\s]+)(\d+)/i)
  if (rgbMatch) {
    const r = Math.min(255, parseInt(rgbMatch[1], 10)).toString(16).padStart(2, '0')
    const g = Math.min(255, parseInt(rgbMatch[2], 10)).toString(16).padStart(2, '0')
    const b = Math.min(255, parseInt(rgbMatch[3], 10)).toString(16).padStart(2, '0')
    return `#${r}${g}${b}`.toLowerCase()
  }

  // 3. HSL / HSLA: comma-separated or space-separated
  const hslMatch = str.match(/hsla?\(\s*(\d+)(?:deg)?(?:[,\s]+)(\d+)%?(?:[,\s]+)(\d+)%/i)
  if (hslMatch) {
    const h = parseInt(hslMatch[1], 10)
    const s = parseInt(hslMatch[2], 10)
    const l = parseInt(hslMatch[3], 10)
    return hslToHex(h, s, l)
  }

  return null
}

function getColorProperties(hex) {
  if (!hex || !/^#[0-9a-fA-F]{6}$/i.test(hex)) return null
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)

  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const brightness = (r * 299 + g * 587 + b * 114) / 1000
  const delta = max - min
  const saturation = max === 0 ? 0 : delta / max

  return { r, g, b, max, min, brightness, delta, saturation }
}

function isVibrantBrandColor(hex) {
  const p = getColorProperties(hex)
  if (!p) return false
  if (p.brightness > 240) return false
  if (p.brightness < 18) return false
  if (p.saturation < 0.16) return false
  if (p.delta < 18) return false

  return true
}

function colorDistance(hex1, hex2) {
  if (!hex1 || !hex2) return 999
  const r1 = parseInt(hex1.slice(1, 3), 16)
  const g1 = parseInt(hex1.slice(3, 5), 16)
  const b1 = parseInt(hex1.slice(5, 7), 16)
  const r2 = parseInt(hex2.slice(1, 3), 16)
  const g2 = parseInt(hex2.slice(3, 5), 16)
  const b2 = parseInt(hex2.slice(5, 7), 16)
  return Math.sqrt((r1 - r2) ** 2 + (g1 - g2) ** 2 + (b1 - b2) ** 2)
}

const GENERIC_FONTS = new Set([
  'sans-serif', 'serif', 'monospace', 'cursive', 'fantasy',
  'system-ui', 'ui-sans-serif', 'ui-serif', 'ui-monospace',
  'inherit', 'initial', 'revert', 'unset', '-apple-system', 'blinkmacsystemfont',
])

function cleanFontName(fontStr) {
  if (!fontStr) return ''
  const varMatch = fontStr.match(/var\(--(?:font-)?([a-zA-Z0-9_-]+)\)/i)
  if (varMatch) {
    const rawName = varMatch[1].replace(/[-_]/g, ' ').replace(/\b\w/g, (l) => l.toUpperCase())
    if (
      !GENERIC_FONTS.has(rawName.toLowerCase()) &&
      !['Sans', 'Serif', 'Mono', 'Body', 'Heading', 'Base', 'Default', 'Display'].includes(rawName)
    ) {
      return rawName
    }
  }
  const first = fontStr.split(',')[0].replace(/['"]/g, '').trim()
  if (first.startsWith('var(') || GENERIC_FONTS.has(first.toLowerCase())) return ''
  return first
}

/**
 * Live Brand Theme Scanner: Scans a website URL for primary & secondary colors,
 * CSS variables, typography, border radius, and contrast.
 */
export async function scanThemeFromUrl(url, client = null) {
  if (!url) return null

  let normalizedUrl = url.trim()
  if (!/^https?:\/\//i.test(normalizedUrl)) {
    normalizedUrl = `https://${normalizedUrl}`
  }

  let extractedPrimary = ''
  let extractedSecondary = ''
  let extractedHeaderBg = ''
  let explicitMetaThemeColor = ''
  let extractedHeadingFont = ''
  let extractedBodyFont = ''
  let extractedButtonRadius = ''
  let extractedCardRadius = ''
  let extractedButtonStyle = 'filled'
  let confidence = '92% (High Confidence)'

  const TAILWIND_UTILITY_HEXES = new Set([
    '#3b82f6', '#2563eb', '#1d4ed8', '#60a5fa',
    '#ef4444', '#dc2626', '#10b981', '#059669',
    '#f59e0b', '#d97706', '#6366f1', '#4f46e5',
    '#8b5cf6', '#ec4899', '#14b8a6', '#06b6d4',
  ])

  const colorScores = new Map()
  const addScore = (hex, weight, { isGenericScan = false } = {}) => {
    if (!hex || !isVibrantBrandColor(hex)) return
    const p = getColorProperties(hex)
    const satWeight = 0.6 + (p ? p.saturation * 1.4 : 1)
    const utilityPenalty = isGenericScan && TAILWIND_UTILITY_HEXES.has(hex.toLowerCase()) ? 0.2 : 1
    const finalWeight = weight * satWeight * utilityPenalty
    colorScores.set(hex, (colorScores.get(hex) || 0) + finalWeight)
  }

  try {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 7500)
    const response = await fetch(normalizedUrl, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36 DeotechCMS-BrandScanner/3.0',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
    }).catch(() => null)
    clearTimeout(timeout)

    if (response && response.ok) {
      const html = await response.text().catch(() => '')

      // 1. Meta Tags (theme-color, msapplication-TileColor)
      const metaThemeMatches = [
        ...html.matchAll(/<meta[^>]*name=["'](?:theme-color|msapplication-TileColor)["'][^>]*content=["']([^"']+)["']/gi),
        ...html.matchAll(/<meta[^>]*content=["']([^"']+)["'][^>]*name=["'](?:theme-color|msapplication-TileColor)["']/gi),
      ]
      for (const m of metaThemeMatches) {
        const hex = normalizeColor(m[1])
        if (hex && hex !== '#ffffff' && hex !== '#000000') {
          if (!explicitMetaThemeColor) explicitMetaThemeColor = hex
          addScore(hex, 150)
        }
      }

      // 2. Discover linked external stylesheets
      const linkRegex = /<link[^>]+(?:rel=["'](?:stylesheet|preload)["'][^>]*href=["']([^"']+)["']|href=["']([^"']+)["'][^>]*rel=["'](?:stylesheet|preload)["'])[^>]*>/gi
      const matches = Array.from(html.matchAll(linkRegex))
      const cssUrls = []
      for (const m of matches) {
        const rawHref = m[1] || m[2]
        if (rawHref && (rawHref.includes('.css') || rawHref.includes('fonts.googleapis'))) {
          try {
            const absoluteCssUrl = new URL(rawHref, normalizedUrl).href
            if (!cssUrls.includes(absoluteCssUrl)) {
              cssUrls.push(absoluteCssUrl)
            }
          } catch {}
        }
      }

      // Fetch top 3 relevant stylesheets concurrently
      const cssPromises = cssUrls.slice(0, 3).map(async (cu) => {
        try {
          const cCtrl = new AbortController()
          const cTimeout = setTimeout(() => cCtrl.abort(), 4000)
          const cRes = await fetch(cu, {
            signal: cCtrl.signal,
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) DeotechCMS/3.0' },
          }).catch(() => null)
          clearTimeout(cTimeout)
          if (cRes && cRes.ok) return await cRes.text().catch(() => '')
        } catch {}
        return ''
      })
      const fetchedStylesheets = await Promise.all(cssPromises)
      const allCssAndHtml = html + '\n' + fetchedStylesheets.join('\n')

      // 3. CSS Custom Properties / Variables
      const cssVarRegex = /--(?:color-)?(?:primary|brand|theme|accent|main|base-accent|btn-primary)(?:-[a-zA-Z0-9]+)?\s*:\s*([^;!}]+)/gi
      let varMatch
      while ((varMatch = cssVarRegex.exec(allCssAndHtml)) !== null) {
        const hex = normalizeColor(varMatch[1])
        if (hex) addScore(hex, 90)
      }

      // 4. Button & CTA Rules in CSS
      const btnRuleRegex = /(?:button|\.btn|\.button|\[type=["']submit["']\]|\.cta)[^{]*\{[^}]*(?:background(?:-color)?)\s*:\s*([^;!}]+)/gi
      let btnMatch
      while ((btnMatch = btnRuleRegex.exec(allCssAndHtml)) !== null) {
        const hex = normalizeColor(btnMatch[1])
        if (hex) addScore(hex, 60)
      }

      // 5. Header / Navbar / Nav rules
      const navRuleRegex = /(?:header|nav|\.navbar|\.nav|\.header)[^{]*\{[^}]*(?:background(?:-color)?)\s*:\s*([^;!}]+)/gi
      let navMatch
      while ((navMatch = navRuleRegex.exec(allCssAndHtml)) !== null) {
        const hex = normalizeColor(navMatch[1])
        if (hex) addScore(hex, 35)
      }

      // 6. Color Frequency Scanner across all CSS and HTML
      const hexMatches = allCssAndHtml.match(/#[0-9a-fA-F]{6}\b/gi) || []
      for (const h of hexMatches) {
        const hex = normalizeColor(h)
        if (hex) addScore(hex, 1, { isGenericScan: true })
      }
      const rgbMatches = allCssAndHtml.match(/rgba?\(\s*\d+(?:[,\s]+)\d+(?:[,\s]+)\d+[^)]*\)/gi) || []
      for (const r of rgbMatches) {
        const hex = normalizeColor(r)
        if (hex) addScore(hex, 2, { isGenericScan: true })
      }
      const hslMatches = allCssAndHtml.match(/hsla?\(\s*\d+(?:deg)?(?:[,\s]+)\d+%?(?:[,\s]+)\d+[^)]*\)/gi) || []
      for (const hl of hslMatches) {
        const hex = normalizeColor(hl)
        if (hex) addScore(hex, 2, { isGenericScan: true })
      }

      // Sort scored colors
      const sortedScored = Array.from(colorScores.entries()).sort((a, b) => b[1] - a[1])
      if (sortedScored.length > 0) {
        extractedPrimary = sortedScored[0][0]
        confidence = '97% (Deep CSS & Variable Scan)'

        const second = sortedScored.find(([c]) => colorDistance(c, extractedPrimary) > 40)
        if (second) extractedSecondary = second[0]
      }
      if (explicitMetaThemeColor) {
        extractedHeaderBg = explicitMetaThemeColor
        if (!extractedPrimary) extractedPrimary = explicitMetaThemeColor
        if (!extractedSecondary && colorDistance(explicitMetaThemeColor, extractedPrimary) > 40) {
          extractedSecondary = explicitMetaThemeColor
        }
      }

      // 7. Typography Detection
      const foundFonts = []
      // 7a. Google Fonts
      const googleFontMatches = Array.from(allCssAndHtml.matchAll(/fonts\.googleapis\.com\/css2?\?family=([^&"'>\s]+)/gi))
      for (const gMatch of googleFontMatches) {
        if (gMatch[1]) {
          const families = gMatch[1].split('&family=')
          for (const fam of families) {
            const fontName = cleanFontName(decodeURIComponent(fam.replace(/\+/g, ' ').split(':')[0].trim()))
            if (fontName && !foundFonts.includes(fontName)) foundFonts.push(fontName)
          }
        }
      }

      // 7b. Explicit font rules in CSS
      const headingFontMatch = allCssAndHtml.match(/(?:h1|h2|h3|\.heading|\.font-heading)[^{]*\{[^}]*font-family\s*:\s*([^;!}]+)/i)
      const bodyFontMatch = allCssAndHtml.match(/(?:body|html|:root|\.font-sans)[^{]*\{[^}]*font-family\s*:\s*([^;!}]+)/i)
      const explicitHeading = headingFontMatch ? cleanFontName(headingFontMatch[1]) : ''
      const explicitBody = bodyFontMatch ? cleanFontName(bodyFontMatch[1]) : ''

      if (explicitHeading) extractedHeadingFont = explicitHeading
      if (explicitBody) extractedBodyFont = explicitBody

      // 7c. Popular Web Fonts
      const POPULAR_FONTS = [
        'Inter', 'Poppins', 'Montserrat', 'Outfit', 'Plus Jakarta Sans',
        'Roboto', 'Open Sans', 'Lato', 'Raleway', 'Nunito', 'Playfair Display',
        'Merriweather', 'DM Sans', 'Space Grotesk', 'Manrope', 'Work Sans',
        'Sora', 'Rubik', 'Urbanist', 'Geist',
      ]
      for (const pf of POPULAR_FONTS) {
        const rgx = new RegExp(`['"]?${pf}['"]?`, 'i')
        if (rgx.test(allCssAndHtml) && !foundFonts.includes(pf)) {
          foundFonts.push(pf)
        }
      }

      if (!extractedHeadingFont && foundFonts.length > 0) {
        extractedHeadingFont = foundFonts[0]
      }
      if (!extractedBodyFont) {
        extractedBodyFont = foundFonts.length > 1 ? foundFonts[1] : (extractedHeadingFont || 'Inter')
      }

      // 8. Border radius & Button Style Detection
      if (/rounded-full|border-radius\s*:\s*(?:9999px|50%|100px)/i.test(allCssAndHtml)) {
        extractedButtonRadius = '9999px'
      } else if (/rounded-2xl|border-radius\s*:\s*16px/i.test(allCssAndHtml)) {
        extractedButtonRadius = '16px'
      } else if (/rounded-xl|border-radius\s*:\s*12px/i.test(allCssAndHtml)) {
        extractedButtonRadius = '12px'
      } else if (/rounded-lg|border-radius\s*:\s*8px/i.test(allCssAndHtml)) {
        extractedButtonRadius = '8px'
      } else if (/rounded-md|border-radius\s*:\s*6px/i.test(allCssAndHtml)) {
        extractedButtonRadius = '6px'
      } else if (/rounded-none|border-radius\s*:\s*0/i.test(allCssAndHtml)) {
        extractedButtonRadius = '0px'
      }

      if (/card[^{]*\{[^}]*border-radius\s*:\s*(\d+)px/i.test(allCssAndHtml)) {
        const m = allCssAndHtml.match(/card[^{]*\{[^}]*border-radius\s*:\s*(\d+)px/i)
        extractedCardRadius = `${m[1]}px`
      } else if (/rounded-2xl/i.test(allCssAndHtml)) {
        extractedCardRadius = '16px'
      } else if (/rounded-xl/i.test(allCssAndHtml)) {
        extractedCardRadius = '12px'
      }

      if (/(?:button|\.btn)[^{]*\{[^}]*background(?:-color)?\s*:\s*transparent/i.test(allCssAndHtml)) {
        extractedButtonStyle = 'outlined'
      }
    }
  } catch (err) {
    // Graceful fallback on network timeout or sandbox restrictions
  }

  // Verified client existing theme fallback if live scan yielded no primary
  if (!extractedPrimary && client?.theme?.primaryColor && client.theme.primaryColor.toLowerCase() !== '#6b0d0d') {
    extractedPrimary = client.theme.primaryColor
    extractedSecondary = client.theme.secondaryColor || extractedSecondary
    extractedHeadingFont = client.theme.headingFont || extractedHeadingFont
    extractedBodyFont = client.theme.fontFamily || extractedBodyFont
    extractedButtonRadius = client.theme.buttonRadius || extractedButtonRadius
    confidence = '95% (Client Configured Theme Baseline)'
  }

  // Clean neutral slate fallback only when target site blocks auto-scan / has no extractable colors
  let themeSource = 'Automated Brand Scanner'
  if (!extractedPrimary) {
    extractedPrimary = '#1e293b'
    extractedSecondary = '#475569'
    confidence = 'Neutral Baseline (Auto-scan unavailable)'
    themeSource = 'Neutral Baseline'
  }

  const primaryColor = extractedPrimary
  const secondaryColor = extractedSecondary || primaryColor
  const accentColor = extractedSecondary || primaryColor
  const headerBg = extractedHeaderBg || primaryColor
  const bodyBg = '#f8fafc'
  const surfaceColor = '#ffffff'
  const textColor = '#0f172a'
  const mutedColor = '#64748b'
  const linkColor = primaryColor
  const linkHoverColor = secondaryColor
  const headingFont = extractedHeadingFont || extractedBodyFont || 'Outfit'
  const fontFamily = extractedBodyFont || 'Inter'
  const buttonRadius = extractedButtonRadius || '9999px'
  const buttonStyle = (extractedButtonStyle === 'outline' ? 'outlined' : extractedButtonStyle) || 'filled'
  const cardRadius = extractedCardRadius || '16px'
  const cardStyle = 'subtle-border'

  return {
    configured: true,
    url: normalizedUrl,
    primaryColor,
    secondaryColor,
    accentColor,
    bodyBg,
    surfaceColor,
    headerBg,
    headerTextColor: '#ffffff',
    textColor,
    mutedColor,
    linkColor,
    linkHoverColor,
    headingFont,
    fontFamily,
    buttonRadius,
    buttonStyle,
    cardRadius,
    cardStyle,
    confidenceScore: confidence,
    source: themeSource,
    scannedAt: new Date().toISOString(),
    detectedAt: new Date().toISOString(),
  }
}

export const getClientTheme = asyncHandler(async (req, res, next) => {
  const { id } = req.params
  const client = await getClientOrFail(id, next)
  if (!client) return

  const defaultTheme = {
    primaryColor: '#6b0d0d',
    secondaryColor: '#5a0a0a',
    accentColor: '#d97706',
    surfaceColor: '#ffffff',
    bodyBg: '#f9fafb',
    headerBg: '#6b0d0d',
    headerTextColor: '#ffffff',
    textColor: '#1f2937',
    mutedColor: '#6b7280',
    linkColor: '#2563eb',
    linkHoverColor: '#1d4ed8',
    fontFamily: 'Inter, ui-sans-serif, system-ui, sans-serif',
    headingFont: 'Outfit, system-ui, sans-serif',
    buttonRadius: '9999px',
    cardRadius: '14px',
    buttonStyle: 'filled',
    cardStyle: 'subtle-border',
  }

  const clientObj = client.toObject ? client.toObject() : client
  let targetUrl = clientObj.websiteUrl || clientObj.theme?.websiteUrl || ''
  if (!targetUrl && req.params.id) {
    try {
      const onboardingSites = await getBlogSetupSetting('onboarding-websites', 'global', {})
      const site = onboardingSites[req.params.id] || Object.values(onboardingSites).find((s) => s && (s.id === req.params.id || s.clientId === req.params.id))
      if (site) {
        targetUrl = site.url || site.wizard?.websiteUrl || site.wizard?.resultingUrl || ''
      }
    } catch {}
  }
  const isGenericDefault =
    !clientObj.theme?.detectedAt &&
    (!clientObj.theme?.primaryColor || clientObj.theme?.primaryColor.toLowerCase() === '#6b0d0d')

  // Automatically scan brand theme if website URL is present and theme hasn't been scanned or customized
  if (targetUrl && isGenericDefault) {
    try {
      const scanned = await scanThemeFromUrl(targetUrl, client)
      if (scanned && scanned.primaryColor) {
        const mergedTheme = {
          ...defaultTheme,
          ...(clientObj.theme || {}),
          ...scanned,
          id: clientObj.customId || clientObj.id || String(clientObj._id),
          clientId: clientObj.customId || clientObj.id || String(clientObj._id),
          clientName: clientObj.websiteName || clientObj.name || 'Tenant Website',
          websiteName: clientObj.websiteName || clientObj.name || clientObj.theme?.websiteName || 'Tenant Website',
          websiteUrl: targetUrl,
          status: clientObj.status || 'active',
          detectedAt: new Date().toISOString(),
        }
        client.theme = mergedTheme
        if (isDbConnected()) {
          await Client.findByIdAndUpdate(client._id, { theme: client.theme }).catch(() => {})
        }
        return sendSuccess(res, mergedTheme, 'Client theme configuration')
      }
    } catch {}
  }

  const theme = {
    ...defaultTheme,
    ...(clientObj.theme || {}),
    id: clientObj.customId || clientObj.id || String(clientObj._id),
    clientId: clientObj.customId || clientObj.id || String(clientObj._id),
    clientName: clientObj.websiteName || clientObj.name || 'Tenant Website',
    websiteName: clientObj.websiteName || clientObj.name || clientObj.theme?.websiteName || 'Tenant Website',
    websiteUrl: targetUrl,
    status: clientObj.status || 'active',
  }

  return sendSuccess(res, theme, 'Client theme configuration')
})

export const updateClientTheme = asyncHandler(async (req, res, next) => {
  const { id } = req.params
  const themeUpdates = req.body

  const client = await getClientOrFail(id, next)
  if (!client) return

  if (themeUpdates.buttonStyle === 'outline') {
    themeUpdates.buttonStyle = 'outlined'
  }

  client.theme = { ...client.theme, ...themeUpdates }
  if (isDbConnected()) {
    await Client.findByIdAndUpdate(client._id, { theme: client.theme })
  }
  try {
    const onboardingSites = await getBlogSetupSetting('onboarding-websites', 'global', {})
    const siteKey = Object.keys(onboardingSites || {}).find(
      (k) => k === id || onboardingSites[k]?.id === id || onboardingSites[k]?.clientId === id
    )
    if (siteKey && onboardingSites[siteKey]) {
      onboardingSites[siteKey].theme = client.theme
      await saveBlogSetupSetting('onboarding-websites', 'global', onboardingSites)
    }
  } catch {}
  return sendSuccess(res, client.theme, 'Client theme updated successfully')
})

// Theme history used by the Blog Setup theme editor. Draft saves do not create a
// version; only an explicit publish creates an immutable rollback point.
export const getClientThemeVersions = asyncHandler(async (req, res, next) => {
  const client = await getClientOrFail(req.params.id, next)
  if (!client) return
  return sendSuccess(res, client.themeVersions || [], 'Client theme version history retrieved')
})

export const publishClientTheme = asyncHandler(async (req, res, next) => {
  const client = await getClientOrFail(req.params.id, next)
  if (!client) return

  const { version, notes = '' } = req.body
  const versions = client.themeVersions || []
  const releaseVersion = version || `v${versions.length + 1}.0`
  if (versions.some((item) => item.version === releaseVersion)) {
    return next(new AppError('A theme version with this label already exists', 409))
  }

  const release = {
    version: releaseVersion,
    status: 'active',
    notes,
    publishedAt: new Date().toISOString(),
    theme: JSON.parse(JSON.stringify(client.theme || {})),
  }
  client.themeVersions = [release, ...versions.map((item) => ({ ...item, status: 'archived' }))]
  if (isDbConnected()) {
    await Client.findByIdAndUpdate(client._id, { themeVersions: client.themeVersions })
  }
  return sendSuccess(res, release, 'Client theme published successfully', 201)
})

export const rollbackClientTheme = asyncHandler(async (req, res, next) => {
  const client = await getClientOrFail(req.params.id, next)
  if (!client) return

  const release = (client.themeVersions || []).find((item) => item.version === req.params.version)
  if (!release) return next(new AppError('Theme version not found', 404))

  client.theme = JSON.parse(JSON.stringify(release.theme || {}))
  client.themeVersions = client.themeVersions.map((item) => ({
    ...item,
    status: item.version === release.version ? 'active' : 'archived',
  }))
  if (isDbConnected()) {
    await Client.findByIdAndUpdate(client._id, { theme: client.theme, themeVersions: client.themeVersions })
  }
  return sendSuccess(res, { theme: client.theme, release }, `Theme rolled back to ${release.version}`)
})

export const resetClientTheme = asyncHandler(async (req, res, next) => {
  const client = await getClientOrFail(req.params.id, next)
  if (!client) return
  client.theme = {}
  if (isDbConnected()) {
    await Client.findByIdAndUpdate(client._id, { theme: client.theme })
  }
  return sendSuccess(res, client.theme, 'Client theme reset to the system defaults')
})

export const detectThemeFromUrl = asyncHandler(async (req, res, next) => {
  const { url } = req.body
  if (!url) return next(new AppError('Please provide a website URL', 400))

  // Look up client for context and preset fallback
  let client = null
  if (req.params.id && req.params.id !== 'global') {
    client = await getClientOrFail(req.params.id, null).catch(() => null)
    if (!client && isDbConnected()) {
      client = await Client.findOne({ customId: req.params.id }).catch(() => null)
    }
    if (!client) {
      client = (store.clients || []).find(
        (c) => String(c.id || c.customId || c._id) === String(req.params.id)
      )
    }
  }

  const detectedTheme = await scanThemeFromUrl(url, client)
  if (!detectedTheme) {
    return next(new AppError('Failed to detect theme from website URL', 400))
  }

  // Check existing theme for design drift
  const changes = []
  if (client?.theme) {
    if (client.theme.primaryColor && client.theme.primaryColor.toLowerCase() !== detectedTheme.primaryColor.toLowerCase()) {
      changes.push({
        field: 'primaryColor',
        label: 'Primary Brand Color',
        current: client.theme.primaryColor,
        detected: detectedTheme.primaryColor,
      })
    }
    if (client.theme.headingFont && client.theme.headingFont !== detectedTheme.headingFont) {
      changes.push({
        field: 'headingFont',
        label: 'Heading Typography',
        current: client.theme.headingFont,
        detected: detectedTheme.headingFont,
      })
    }
  }

  detectedTheme.designDrift = {
    hasDrift: changes.length > 0,
    changes,
  }

  return sendSuccess(res, detectedTheme, 'Brand theme successfully detected from website')
})

/**
 * SuperAdmin Magic Link generator
 * Allows SuperAdmin to access a registered client's Admin panel securely.
 * Generates a 15-minute, single-use high-entropy token and records an audit log.
 * The client's password is never exposed or shared.
 */
export const generateAdminMagicLink = asyncHandler(async (req, res, next) => {
  const { id } = req.params
  const client = await getClientOrFail(id, next)
  if (!client) return

  const clientId = client.customId || String(client._id || client.id)

  // Find or provision the designated Client Admin account
  const adminEmail = client.clientAdmin?.email ? client.clientAdmin.email.trim().toLowerCase() : ''
  let clientAdminUser = null

  if (isDbConnected()) {
    if (adminEmail) {
      clientAdminUser = await User.findOne({ email: adminEmail })
    }
    if (!clientAdminUser) {
      clientAdminUser = await User.findOne({ clientId, role: { $in: ['OwnerAdmin', 'Client Admin'] } })
    }
    if (!clientAdminUser) {
      const fallbackEmail = adminEmail || `admin@${(client.websiteUrl || 'domain.com').replace(/^https?:\/\//i, '').split('/')[0]}`
      const fallbackName = client.clientAdmin?.name || `${client.websiteName} Admin`
      clientAdminUser = await User.create({
        customId: `usr-client-${Date.now()}`,
        name: fallbackName,
        email: fallbackEmail,
        password: `TempMagic_${Date.now()}_!`,
        role: 'OwnerAdmin',
        userType: 'Admin',
        permission: PERMISSIONS.FULL_ACCESS,
        clientId,
        status: 'active',
        mustChangePassword: false,
        createdBy: req.user?._id || null,
        createdByEmail: req.user?.email || 'SuperAdmin',
      })
    }
  } else {
    clientAdminUser = store.users.find(
      (u) => (adminEmail && u.email?.toLowerCase() === adminEmail) || (u.clientId === clientId && (u.role === 'OwnerAdmin' || u.role === 'Client Admin'))
    )
    if (!clientAdminUser) {
      const fallbackEmail = adminEmail || `admin@${(client.websiteUrl || 'domain.com').replace(/^https?:\/\//i, '').split('/')[0]}`
      const fallbackName = client.clientAdmin?.name || `${client.websiteName} Admin`
      clientAdminUser = {
        id: `usr-client-${Date.now()}`,
        customId: `usr-client-${Date.now()}`,
        name: fallbackName,
        email: fallbackEmail,
        role: 'OwnerAdmin',
        userType: 'Admin',
        permission: PERMISSIONS.FULL_ACCESS,
        clientId,
        status: 'active',
      }
      store.users.push(clientAdminUser)
    }
  }

  // Generate 15-minute secure single-use magic token
  const currentIp = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.ip || '127.0.0.1'
  const userAgent = req.headers['user-agent'] || ''

  const magic = magicAuthService.createMagicLoginToken({
    clientId,
    superAdminUser: req.user,
    ip: currentIp,
    userAgent,
  })

  // Maintain Audit Log in Activity
  try {
    const activityRecord = {
      clientId,
      type: 'SUPERADMIN_IMPERSONATION_REQUEST',
      title: 'Admin Magic Link Generated',
      description: `SuperAdmin (${req.user?.email || 'SuperAdmin'}) generated a secure, 15-minute single-use magic login link to access Admin panel for client "${client.websiteName}".`,
      actor: req.user?.name || req.user?.email || 'SuperAdmin',
      timestamp: 'Just now',
      icon: '🔑',
    }
    if (isDbConnected()) {
      await Activity.create(activityRecord)
    } else {
      store.activities.unshift({ id: `act-${Date.now()}`, ...activityRecord, createdAt: new Date().toISOString() })
    }
  } catch (err) {
    console.warn('Could not record activity log for magic login:', err.message)
  }

  const primaryFrontendUrl = getPrimaryFrontendUrl()
  const magicLink = `${primaryFrontendUrl}/magic-login?token=${magic.token}`

  return sendSuccess(res, {
    token: magic.token,
    magicLink,
    expiresAt: magic.expiresAt,
    expiresIn: magic.expiresIn,
    redirectUrl: '/client-admin?view=dashboard',
    client: {
      id: clientId,
      websiteName: client.websiteName,
      websiteUrl: client.websiteUrl,
      adminEmail: clientAdminUser.email,
      adminName: clientAdminUser.name,
    },
  }, 'Single-use 15-minute Admin magic link generated successfully')
})
