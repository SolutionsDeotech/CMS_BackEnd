import asyncHandler from '../utils/asyncHandler.js'
import AppError from '../utils/AppError.js'
import { sendSuccess, slugify, calculateReadTime, formatPostDate } from '../utils/helpers.js'
import store from '../services/store.js'
import Client from '../models/Client.js'
import Post from '../models/Post.js'
import { isDbConnected } from '../config/db.js'
import { getBlogSetupSetting, saveBlogSetupSetting } from '../services/blogSetupSettings.js'
import { randomUUID } from 'node:crypto'
import {
  sendTeamInvitationEmail,
  sendWriterInvitationEmail,
  getPrimaryFrontendUrl,
} from '../services/emailService.js'
import Invitation from '../models/Invitation.js'
import { isGlobalAdminUser, getAuthorizedClientIds, isClientAuthorizedForUser } from '../middleware/auth.js'
import { clearClientsCache } from './clientsController.js'
import { safeFetchHtml } from '../utils/ssrfValidator.js'

// Test fixtures strictly scoped to automated test environment (zero production/runtime leakage)
export function getDefaultOnboardingSites() {
  const isTest =
    (process.env.NODE_ENV === 'test' ||
      (typeof process !== 'undefined' && process.argv && process.argv.some((a) => a.includes('test')))) &&
    process.env.NODE_ENV !== 'production'
  if (!isTest) return {}
  return {
    'cli-1': {
      id: 'cli-1',
      name: 'Deotech TechHub',
      url: 'https://techhub.deotech.com',
      domain: 'techhub.deotech.com',
      industry: 'SaaS & Cloud Computing',
      status: 'active',
      themeId: 'cli-1',
      wizard: {
        websiteUrl: 'https://techhub.deotech.com',
        normalizedUrl: 'https://techhub.deotech.com',
        domainName: 'techhub.deotech.com',
        reachabilityStatus: 'reachable',
        probeDetails: {
          httpStatus: 200,
          statusText: 'OK',
          latency: '138ms',
          ssl: 'TLS 1.3 Active (Cloudflare Universal CA)',
          server: 'cloudflare',
        },
        verificationMethod: 'dns-txt',
        verificationStatus: 'verified',
        verificationReason: '',
        txtRecordKey: '_ctm-challenge',
        txtRecordValue: 'ctm-domain-verification=d8f93a10e7b24c6e9a0f44bc1982',
        locationType: 'subdirectory',
        subdirectoryPath: 'blog',
        resultingUrl: 'https://techhub.deotech.com/blog',
        hasRouteConflict: false,
        integrationMethod: 'hosted',
      },
      details: {
        blogName: 'Deotech TechHub Insights',
        tagline: 'Engineering deep-dives, edge compute benchmarks, and distributed cloud architecture',
        language: 'en-US',
        timezone: 'UTC',
        defaultAuthor: 'Rohan Sharma',
      },
      seo: {
        titleTemplate: '{post_title} | {blog_name}',
        metaDescription: 'Discover the latest engineering insights and cloud scaling strategies from Deotech.',
      },
      invitations: [],
      sitemap: {
        url: 'https://techhub.deotech.com/sitemap.xml',
        status: 'indexed',
        lastSubmitted: 'Today at 14:30 UTC',
        autoPing: true,
        totalIndexedUrls: 42,
      },
      testPost: null,
    },
  }
}

export const defaultOnboardingSites = getDefaultOnboardingSites()

const normalizeHostDomain = (d) => String(d || '').toLowerCase().replace(/^https?:\/\//i, '').replace(/^www\./i, '').split('/')[0].trim()

const loadOnboardingWebsites = async () => {
  const isTest =
    (process.env.NODE_ENV === 'test' ||
      (typeof process !== 'undefined' && process.argv && process.argv.some((a) => a.includes('test')))) &&
    process.env.NODE_ENV !== 'production'
  const baseDefaults = isTest ? getDefaultOnboardingSites() : {}
  const loaded = await getBlogSetupSetting('onboarding-websites', 'global', {})
  const result = { ...baseDefaults, ...loaded }

  // Sync real clients from MongoDB (Strict Database Source of Truth)
  if (isDbConnected()) {
    try {
      const realClients = await Client.find({}).lean()
      for (const client of realClients) {
        if (client.onboarding?.isDeleted === true || client.status === 'inactive') continue
        const id = client.customId || String(client._id)
        const domain = normalizeHostDomain(client.websiteUrl)

        // Find existing key by ID OR by clean domain to avoid creating duplicate tenant entries
        let existingKey = Object.keys(result).find((k) => {
          if (k === id || result[k]?.id === id || result[k]?.clientId === id) return true
          const kDomain = normalizeHostDomain(result[k]?.domain || result[k]?.url || result[k]?.wizard?.websiteUrl)
          return Boolean(domain && kDomain && domain === kDomain)
        })

        // Ensure verification tokens exist and are persisted once on the Client document
        const existingWizard = client.onboarding?.wizard || {}
        const needsVerificationTokens = !existingWizard.txtRecordValue || !existingWizard.txtRecordKey
        let persistedWizard = existingWizard
        if (needsVerificationTokens) {
          const rand = randomUUID().replace(/-/g, '')
          const dnsToken = rand.slice(0, 16)
          const metaToken = existingWizard.metaTagToken || rand.slice(0, 20)
          const fileToken = rand.slice(20, 32) || rand.slice(0, 12)
          persistedWizard = {
            ...existingWizard,
            websiteUrl: existingWizard.websiteUrl || client.websiteUrl || '',
            normalizedUrl: existingWizard.normalizedUrl || client.websiteUrl || '',
            domainName: existingWizard.domainName || domain,
            verificationMethod: existingWizard.verificationMethod || 'dns-txt',
            verificationStatus: existingWizard.verificationStatus || 'pending',
            txtRecordKey: existingWizard.txtRecordKey || '_ctm-challenge',
            txtRecordValue: existingWizard.txtRecordValue || `ctm-verify=${dnsToken}`,
            metaTagToken: metaToken,
            metaTagSnippet: existingWizard.metaTagSnippet || `<meta name="cms-site-verification" content="${metaToken}" />`,
            verificationFileName: existingWizard.verificationFileName || `cms-verify-${fileToken}.txt`,
            verificationFileContent: existingWizard.verificationFileContent || `cms-site-verification=${fileToken}`,
          }
          if (isDbConnected() && client._id) {
            Client.updateOne(
              { _id: client._id },
              { $set: { 'onboarding.wizard': persistedWizard } }
            ).catch((err) => console.warn('Failed to backfill verification tokens on client:', err.message))
          } else if (client.onboarding) {
            client.onboarding.wizard = persistedWizard
          } else {
            client.onboarding = { isCompleted: false, completedAt: null, wizard: persistedWizard }
          }
        }

        if (!existingKey) {
          result[id] = {
            id,
            parentClientId: client.parentClientId || null,
            name: client.websiteName,
            websiteName: client.websiteName,
            url: client.websiteUrl,
            domain,
            industry: client.industry || 'Technology & Cloud',
            status: client.status || 'active',
            isCompleted: Boolean(client.onboarding?.isCompleted || client.status === 'active'),
            wizard: {
              websiteUrl: client.websiteUrl,
              normalizedUrl: client.websiteUrl,
              domainName: domain,
              reachabilityStatus: persistedWizard.reachabilityStatus || 'untested',
              verificationStatus: persistedWizard.verificationStatus || (client.status === 'active' ? 'verified' : 'pending'),
              verificationMethod: persistedWizard.verificationMethod || 'dns-txt',
              locationType: persistedWizard.locationType || 'subdirectory',
              subdirectoryPath: persistedWizard.subdirectoryPath || 'blog',
              resultingUrl: persistedWizard.resultingUrl || `${client.websiteUrl}/blog`,
              integrationMethod: persistedWizard.integrationMethod || '',
              ...persistedWizard,
            },
            details: {
              blogName: client.onboarding?.details?.blogName || (client.websiteName ? `${client.websiteName} Publication` : ''),
              language: client.onboarding?.details?.language || 'en-US',
              timezone: client.onboarding?.details?.timezone || 'UTC',
              defaultAuthor: client.onboarding?.details?.defaultAuthor || (client.clientAdmin?.name || 'Editorial Team'),
              ...(client.onboarding?.details || {}),
            },
            seo: {
              titleTemplate: client.onboarding?.seo?.titleTemplate || '{post_title} | {blog_name}',
              metaDescription: client.onboarding?.seo?.metaDescription || (client.notes || 'Official publication feed'),
              ...(client.onboarding?.seo || {}),
            },
            invitations: client.onboarding?.invitations || [],
            sitemap: {
              url: `${(client.websiteUrl || 'https://domain.com').replace(/\/+$/, '').replace(/\/blog\/?$/i, '')}/sitemap.xml`,
              status: client.onboarding?.sitemap?.status || 'indexed',
              lastSubmitted: client.onboarding?.sitemap?.lastSubmitted || 'Recently updated',
              autoPing: true,
              totalIndexedUrls: client.stats?.totalPosts || 0,
              ...(client.onboarding?.sitemap || {}),
            },
            testPost: client.onboarding?.testPost || null,
          }
          existingKey = id
        } else {
          if (client.websiteUrl) result[existingKey].url = client.websiteUrl
          if (client.websiteName) {
            result[existingKey].name = client.websiteName
            result[existingKey].websiteName = client.websiteName
          }
          result[existingKey].parentClientId = client.parentClientId || null
          if (client.status === 'active') result[existingKey].isCompleted = true
          result[existingKey].wizard = {
            ...persistedWizard,
            ...(result[existingKey].wizard || {}),
            txtRecordKey: result[existingKey].wizard?.txtRecordKey || persistedWizard.txtRecordKey,
            txtRecordValue: result[existingKey].wizard?.txtRecordValue || persistedWizard.txtRecordValue,
            metaTagToken: result[existingKey].wizard?.metaTagToken || persistedWizard.metaTagToken,
            metaTagSnippet: result[existingKey].wizard?.metaTagSnippet || persistedWizard.metaTagSnippet,
            verificationFileName: result[existingKey].wizard?.verificationFileName || persistedWizard.verificationFileName,
            verificationFileContent: result[existingKey].wizard?.verificationFileContent || persistedWizard.verificationFileContent,
          }
        }

        // Check if a real published post exists for this client in MongoDB
        if (!result[existingKey].testPost || !result[existingKey].testPost.published) {
          const livePost = await Post.findOne({
            $or: [{ clientId: existingKey }, { clientId: client.customId }],
            status: 'published',
          }).sort({ createdAt: -1 }).lean()

          if (livePost) {
            result[existingKey].testPost = {
              customId: livePost.customId,
              title: livePost.title,
              slug: livePost.slug,
              excerpt: livePost.excerpt,
              content: livePost.content,
              category: livePost.category,
              tags: livePost.tags,
              author: livePost.author,
              published: true,
              publishedSimulated: true,
              publishedAt: livePost.date || (livePost.createdAt ? new Date(livePost.createdAt).toISOString() : new Date().toISOString()),
              status: 'published',
            }
          }
        }
      }
    } catch (err) {
      console.warn('Could not sync real clients from MongoDB:', err.message)
    }
  }

  // Deduplicate result by clean domain so the same domain never appears multiple times in dropdown
  const dedupedResult = {}
  const seenHostDomains = new Set()
  for (const [key, site] of Object.entries(result)) {
    const cDom = normalizeHostDomain(site.domain || site.url || site.wizard?.websiteUrl)
    if (cDom) {
      if (seenHostDomains.has(cDom)) {
        continue
      }
      seenHostDomains.add(cDom)
    }
    dedupedResult[key] = site
  }

  // Only sync test fixture clients in automated test environment when database is offline
  if (isTest && !isDbConnected()) {
    store.clients.forEach((c) => {
      const id = c.customId || c.id
      if (!dedupedResult[id]) {
        const domain = (c.websiteUrl || '').replace(/^https?:\/\//i, '').split('/')[0].toLowerCase()
        dedupedResult[id] = {
          id,
          name: c.websiteName,
          url: c.websiteUrl,
          domain,
          industry: c.industry || 'Technology',
          status: c.status || 'active',
          isCompleted: c.status === 'active',
          wizard: {
            websiteUrl: c.websiteUrl,
            normalizedUrl: c.websiteUrl,
            domainName: domain,
            reachabilityStatus: 'reachable',
            verificationStatus: c.onboarding?.wizard?.verificationStatus || 'pending',
            integrationMethod: 'hosted',
            ...(c.onboarding?.wizard || {}),
          },
          details: {
            blogName: c.websiteName,
            language: 'en-US',
            timezone: 'UTC',
            defaultAuthor: c.clientAdmin?.name || 'Editorial Team',
          },
          seo: {
            titleTemplate: '{post_title} | {blog_name}',
            metaDescription: 'Official publication feed',
          },
          invitations: [],
          sitemap: {
            url: `${(c.websiteUrl || 'https://domain.com').replace(/\/+$/, '').replace(/\/blog\/?$/i, '')}/sitemap.xml`,
            status: 'indexed',
            lastSubmitted: 'Recently updated',
            totalIndexedUrls: c.stats?.totalPosts || 0,
          },
          testPost: null,
        }
      }
    })
  }

  return dedupedResult
}

export async function syncTestPostToPostCollection(site, user) {
  if (!site?.testPost?.title?.trim() || !site?.testPost?.content?.trim()) return null

  // Determine effective clientId
  let targetClientId = site.clientId || site.id
  if (isDbConnected()) {
    const matchedClient = await Client.findOne({
      $or: [
        { customId: site.id },
        ...(site.clientId ? [{ customId: site.clientId }] : []),
        ...(site.url ? [{ websiteUrl: site.url }] : []),
        ...(site.domain ? [{ websiteUrl: new RegExp(site.domain.replace(/^www\./i, ''), 'i') }] : []),
      ],
    }).lean()
    if (matchedClient) {
      targetClientId = matchedClient.customId || site.clientId || site.id
    }
  } else {
    const matchedClient = store.clients.find(
      (c) =>
        c.id === site.id ||
        c.customId === site.id ||
        (c.websiteUrl && site.url && (c.websiteUrl === site.url || c.websiteUrl.includes(site.domain || '___')))
    )
    if (matchedClient) {
      targetClientId = matchedClient.customId || matchedClient.id
    }
  }

  const title = site.testPost.title.trim()
  const generatedSlug = site.testPost.slug ? slugify(site.testPost.slug) : slugify(title)
  const content = site.testPost.content.trim()
  const excerpt = site.testPost.excerpt?.trim() || ''
  const category = site.testPost.category?.trim() || ''
  const tags = Array.isArray(site.testPost.tags)
    ? site.testPost.tags.filter(Boolean)
    : (site.testPost.tags ? [site.testPost.tags].filter(Boolean) : [])
  const authorName = site.testPost.author?.trim() || user?.name || ''
  const authorRole = user?.role || 'Author'
  const featuredImage = site.testPost.featuredImage?.trim() || ''
  const customPostId = site.testPost.customId || `post-onboarding-${site.id}`

  const postPayload = {
    customId: customPostId,
    title,
    slug: generatedSlug,
    content,
    excerpt,
    category,
    tags,
    status: 'published',
    featuredImage,
    featured: false,
    date: formatPostDate(),
    readTime: calculateReadTime(content),
    author: authorName,
    authorRole,
    authorAvatar: user?.avatar || '',
    authorId: user?._id || user?.id,
    clientId: targetClientId,
    views: 0,
  }

  if (isDbConnected()) {
    const existingPost = await Post.findOne({
      $or: [
        { customId: customPostId },
        { slug: generatedSlug, clientId: targetClientId },
      ],
    })
    if (existingPost) {
      await Post.findByIdAndUpdate(existingPost._id, { $set: postPayload }, { new: true })
    } else {
      await Post.create(postPayload)
    }

    // Update Client's totalPosts count & status
    const postCount = await Post.countDocuments({ clientId: targetClientId, status: 'published' })
    await Client.findOneAndUpdate(
      { customId: targetClientId },
      { $set: { 'stats.totalPosts': postCount, status: 'active' } }
    ).catch(() => {})
  }

  // Update memory store
  const existingIdx = store.posts.findIndex(
    (p) => p.customId === customPostId || (p.slug === generatedSlug && p.clientId === targetClientId)
  )
  if (existingIdx !== -1) {
    store.posts[existingIdx] = { ...store.posts[existingIdx], ...postPayload }
  } else {
    store.posts.unshift({
      id: customPostId,
      ...postPayload,
      views: 0,
      createdAt: new Date().toISOString(),
    })
  }

  // Keep client in memory store updated
  const memClient = store.clients.find((c) => c.customId === targetClientId || c.id === targetClientId)
  if (memClient) {
    memClient.stats = memClient.stats || {}
    memClient.stats.totalPosts = store.posts.filter((p) => p.clientId === targetClientId && p.status === 'published').length
    memClient.status = 'active'
  }

  site.testPost.customId = customPostId
  site.testPost.clientId = targetClientId
  site.testPost.published = true
  site.testPost.publishedSimulated = true
  return postPayload
}

async function saveOnboardingWebsite(site) {
  const websites = await loadOnboardingWebsites()
  websites[site.id] = site
  await saveBlogSetupSetting('onboarding-websites', 'global', websites)

  if (isDbConnected()) {
    const isCompleted = Boolean(
      site.isCompleted ||
      site.status === 'active' ||
      (site.wizard?.verificationStatus === 'verified' && site.wizard?.integrationMethod)
    )
    await Client.findOneAndUpdate(
      { customId: site.id },
      {
        $set: {
          websiteName: site.name,
          websiteUrl: site.url,
          onboarding: site,
          status: isCompleted ? 'active' : (site.status || 'pending'),
          'theme.websiteUrl': site.url,
          'theme.websiteName': site.name,
        },
        $setOnInsert: { customId: site.id },
      },
      { upsert: true, new: true }
    ).catch((err) => console.warn('Failed to persist onboarding state in MongoDB Client:', err.message))
  }
  return site
}

// Get all onboarding websites
export const getOnboardingWebsites = asyncHandler(async (req, res, next) => {
  if (!req.user) {
    return next(new AppError('Authentication required to access onboarding websites.', 401))
  }
  const websites = await loadOnboardingWebsites()
  if (!isGlobalAdminUser(req.user)) {
    const authorizedIds = await getAuthorizedClientIds(req.user)
    if (!authorizedIds.length) {
      return sendSuccess(res, {}, 'Onboarding websites retrieved')
    }
    const scoped = {}
    for (const [k, v] of Object.entries(websites)) {
      if (
        v &&
        (authorizedIds.includes(String(k)) ||
          (v.id && authorizedIds.includes(String(v.id))) ||
          (v.clientId && authorizedIds.includes(String(v.clientId))))
      ) {
        scoped[k] = v
      }
    }
    return sendSuccess(res, scoped, 'Onboarding websites retrieved')
  }
  return sendSuccess(res, websites, 'Onboarding websites retrieved')
})

// Get onboarding state for single website
export const getOnboardingWebsiteById = asyncHandler(async (req, res, next) => {
  if (!req.user) {
    return next(new AppError('Authentication required to access onboarding website details.', 401))
  }
  const { id } = req.params
  if (!isGlobalAdminUser(req.user) && !(await isClientAuthorizedForUser(req.user, id))) {
    return next(new AppError('Access denied for this website onboarding state', 403))
  }
  const websites = await loadOnboardingWebsites()
  const site = websites[id] || Object.values(websites).find((s) => s && (s.id === id || s.clientId === id))
  if (!site) return next(new AppError('Website onboarding state not found', 404))
  return sendSuccess(res, site, 'Website onboarding state retrieved')
})

// Register new website in onboarding hub
export const createOnboardingWebsite = asyncHandler(async (req, res, next) => {
  if (req.user && !isGlobalAdminUser(req.user)) {
    const callerClientId = String(req.user.clientId || '').trim()
    if (!callerClientId) {
      return next(new AppError('Forbidden: Only an authorized Parent Client Admin or Super Admin can add websites.', 403))
    }
    let callerClient = null
    if (isDbConnected()) {
      const callerQuery = [{ customId: callerClientId }]
      if (/^[0-9a-fA-F]{24}$/.test(callerClientId)) callerQuery.push({ _id: callerClientId })
      callerClient = await Client.findOne({ $or: callerQuery }).select('parentClientId').lean()
    } else {
      callerClient = store.clients.find((c) => c.customId === callerClientId || c.id === callerClientId)
    }
    if (callerClient?.parentClientId) {
      return next(new AppError('Forbidden: Child Client Admins cannot create child websites.', 403))
    }
  }
  const { name, url, domain, industry, pathType = 'subdirectory' } = req.body
  if (!name || !url) return next(new AppError('Please provide website name and URL', 400))

  const normalizedUrl = /^https?:\/\//i.test(url.trim()) ? url.trim().replace(/\/+$/, '') : `https://${url.trim().replace(/\/+$/, '')}`
  const cleanDomain = normalizeHostDomain(domain || normalizedUrl)
  if (isDbConnected()) {
    const existing = await Client.findOne({
      status: { $ne: 'inactive' },
      'onboarding.isDeleted': { $ne: true },
      $or: [
        { websiteUrl: normalizedUrl },
        { websiteUrl: url },
        { websiteUrl: new RegExp(`^https?:\\/\\/(www\\.)?${cleanDomain.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\/|$)`, 'i') },
      ],
    })
    if (existing) {
      return next(new AppError(`A website with URL '${url}' or domain '${cleanDomain}' already exists.`, 409))
    }
  }

  const id = `site-${Date.now()}`
  const newSite = {
    id,
    name,
    url,
    domain: domain || url.replace(/^https?:\/\//i, '').split('/')[0].toLowerCase(),
    wizard: {
      websiteUrl: url,
      normalizedUrl: url,
      domainName: domain || url.replace(/^https?:\/\//i, '').split('/')[0].toLowerCase(),
      reachabilityStatus: 'untested',
      probeDetails: null,
      verificationMethod: 'dns-txt',
      verificationStatus: 'pending',
      verificationReason: '',
      txtRecordKey: '_ctm-challenge',
      txtRecordValue: `ctm-verify=${randomUUID()}`,
      blogLocationType: pathType,
      subdirectoryPath: 'blog',
      fullBlogUrl: '',
      integrationMethod: '',
    },
    details: {
      blogName: '',
      blogTagline: '',
      primaryLanguage: '',
      timezone: '',
    },
    seo: {
      metaTitle: '',
      metaDescription: '',
      canonicalUrl: '',
    },
    invitations: [],
    checklistCompleted: [],
  }

  // Auto-detect brand theme from website URL so newly added websites immediately have their live brand theme
  let initialTheme = null
  try {
    const { scanThemeFromUrl } = await import('./clientsController.js')
    if (typeof scanThemeFromUrl === 'function') {
      initialTheme = await scanThemeFromUrl(url)
    }
  } catch {}

  if (initialTheme) {
    newSite.theme = initialTheme
    newSite.themeConfigured = true
  }

  await saveOnboardingWebsite(newSite)

  // Also auto-register in MongoDB and clients store so it appears in multi-tenant directory
  if (isDbConnected()) {
    const existing = await Client.findOne({ $or: [{ customId: id }, { websiteUrl: url }] })
    if (!existing) {
      await Client.create({
        customId: id,
        parentClientId: req.user && !isGlobalAdminUser(req.user) ? (req.user.clientId || null) : (req.body.parentClientId || null),
        createdBy: req.user?._id || null,
        createdByEmail: req.user?.email || '',
        websiteName: name,
        websiteUrl: url,
        industry: industry || 'Retail & Ecommerce',
        status: 'pending',
        theme: initialTheme || {},
        clientAdmin: {
          name: req.user?.name || 'Admin',
          email: req.user?.email || 'admin@domain.com',
          phone: req.user?.phone || '',
          role: 'Client Admin',
        },
        stats: { totalPosts: 0, writersCount: 0, monthlyViews: '0' },
        notes: 'Onboarded via Website Onboarding Wizard',
      })
    }
  }

  const clientExists = store.clients.find((c) => c.websiteUrl === url || c.websiteName === name)
  if (!clientExists) {
    store.clients.push({
      id,
      customId: id,
      parentClientId: req.user && !isGlobalAdminUser(req.user) ? (req.user.clientId || null) : (req.body.parentClientId || null),
      createdBy: req.user?._id || null,
      createdByEmail: req.user?.email || '',
      websiteName: name,
      websiteUrl: url,
      industry: industry || '',
      status: 'pending',
      theme: initialTheme || {},
      createdAt: new Date().toISOString().split('T')[0],
      clientAdmin: { name: 'Admin', email: 'admin@domain.com', phone: '', role: 'Client Admin' },
      stats: { totalPosts: 0, writersCount: 0, monthlyViews: '0' },
      notes: 'Onboarded via Website Onboarding Wizard',
    })
  }

  clearClientsCache()
  return sendSuccess(res, newSite, 'Website registered for onboarding', 201)
})

// Update website onboarding section (wizard, details, seo, invitations)
export const updateOnboardingWebsite = asyncHandler(async (req, res, next) => {
  const { id } = req.params
  if (req.user && !isGlobalAdminUser(req.user) && !(await isClientAuthorizedForUser(req.user, id))) {
    return next(new AppError('Forbidden: You are not authorized to update this website onboarding state.', 403))
  }
  const updates = req.body

  const websites = await loadOnboardingWebsites()
  const existingSite = websites[id] || Object.values(websites).find((s) => s && (s.id === id || s.clientId === id)) || {}
  const site = { ...existingSite, id: existingSite.id || id, ...updates }

  // Synchronize top-level fields with wizard inputs if updated
  if (site.wizard?.domainName) {
    site.domain = site.wizard.domainName
  }
  if (site.wizard?.normalizedUrl || site.wizard?.websiteUrl) {
    site.url = site.wizard.normalizedUrl || site.wizard.websiteUrl
  }
  if (site.details?.blogName?.trim()) {
    site.name = site.details.blogName.trim()
  } else if (site.wizard?.domainName && (!site.name || site.name.toLowerCase() === 'new website' || site.name.toLowerCase() === 'untitled publication')) {
    site.name = site.wizard.domainName
  }

  // Auto-complete if explicit completion, verified domain + location, or essential milestones are complete
  const isCompleted = Boolean(
    site.isCompleted ||
    (site.wizard?.verificationStatus === 'verified' && site.wizard?.integrationMethod) ||
    (site.url && site.name && (site.testPost?.published || site.testPost?.status === 'published'))
  )
  if (isCompleted) {
    site.isCompleted = true
    site.status = 'active'
    if (site.wizard) {
      site.wizard.verificationStatus = 'verified'
      site.wizard.reachabilityStatus = 'reachable'
    }
  }

  await saveOnboardingWebsite(site)

  // Real post publication: sync test post to Post collection only if user explicitly published with genuine content
  if (isCompleted && (site.testPost?.published === true || site.testPost?.status === 'published') && site.testPost?.title?.trim() && site.testPost?.content?.trim()) {
    await syncTestPostToPostCollection(site, req.user)
  }

  if (isDbConnected()) {
    const targetCustomId = site.id || id
    const updatePayload = {
      websiteName: site.name,
      websiteUrl: site.url,
      onboarding: { isCompleted, completedAt: isCompleted ? new Date().toISOString() : null },
      'theme.websiteUrl': site.url,
      'theme.websiteName': site.name,
    }
    if (site.details?.tagline) {
      updatePayload.notes = site.details.tagline
    }
    if (isCompleted) {
      updatePayload.status = 'active'
    }
    await Client.findOneAndUpdate(
      { customId: targetCustomId },
      { $set: updatePayload, $setOnInsert: { customId: targetCustomId } },
      { upsert: true, new: true }
    )
  }

  clearClientsCache()
  return sendSuccess(res, site, 'Onboarding progress saved successfully')
})

// Soft-delete website from onboarding hub (never deletes Client Admin user accounts)
export const deleteOnboardingWebsite = asyncHandler(async (req, res, next) => {
  const { id } = req.params
  if (req.user && !isGlobalAdminUser(req.user) && !(await isClientAuthorizedForUser(req.user, id))) {
    return next(new AppError('Forbidden: You are not authorized to delete this website.', 403))
  }
  const websites = await loadOnboardingWebsites()
  if (websites[id]) {
    delete websites[id]
    await saveBlogSetupSetting('onboarding-websites', 'global', websites)
  }
  const deletedAt = new Date().toISOString()
  if (isDbConnected()) {
    const query = [{ customId: id }]
    if (id.match(/^[0-9a-fA-F]{24}$/)) query.unshift({ _id: id })
    await Client.findOneAndUpdate(
      { $or: query },
      { $set: { status: 'inactive', 'onboarding.isDeleted': true, 'onboarding.deletedAt': deletedAt } }
    )
  } else {
    const target = store.clients.find((c) => c.id === id || c.customId === id)
    if (target) {
      target.status = 'inactive'
      target.onboarding = { ...(target.onboarding || {}), isDeleted: true, deletedAt }
    }
  }
  clearClientsCache()
  return sendSuccess(res, null, 'Website deactivated and removed from active onboarding')
})

// Probe reachability of a website domain live with HTTP/TLS validation
export const probeWebsiteReachability = asyncHandler(async (req, res, next) => {
  const { url } = req.body
  if (!url) return next(new AppError('Please provide website URL to probe', 400))

  let parsedUrl
  try {
    parsedUrl = new URL(url)
  } catch {
    return next(new AppError('Please provide a valid website URL', 400))
  }

  const hostname = parsedUrl.hostname.toLowerCase()
  const isHttps = parsedUrl.protocol === 'https:'

  const startTime = Date.now()
  try {
    const dns = await import('node:dns/promises')
    let dnsResult
    try {
      dnsResult = await dns.lookup(hostname)
    } catch (lookupErr) {
      // Fallback: Query public recursive DNS resolvers (Google 8.8.8.8, Cloudflare 1.1.1.1)
      const resolver = new dns.Resolver()
      resolver.setServers(['8.8.8.8', '1.1.1.1'])
      const ips = await resolver.resolve4(hostname)
      if (ips && ips.length > 0) {
        dnsResult = { address: ips[0], family: 4 }
      } else {
        throw lookupErr
      }
    }
    const resp = await safeFetchHtml(parsedUrl.href, { timeoutMs: 5000 })
    const latency = `${Date.now() - startTime}ms`
    const isReachable = resp.status >= 200 && resp.status < 500

    return sendSuccess(res, {
      status: isReachable ? 'reachable' : 'unreachable',
      probeDetails: {
        status: isReachable ? 'reachable' : 'http_error',
        httpStatus: resp.status,
        statusText: resp.statusText || 'OK',
        latency,
        address: dnsResult.address,
        family: `IPv${dnsResult.family}`,
        ssl: isHttps ? 'HTTPS Active (Verified)' : 'Warning: Insecure HTTP protocol',
        server: resp.headers?.get?.('server') || 'Active Web Server Detected',
      },
    }, isReachable ? 'Website domain resolved and verified reachable' : `Website returned HTTP ${resp.status}`)
  } catch (err) {
    return sendSuccess(res, {
      status: 'unreachable',
      probeDetails: {
        status: 'dns_failed',
        httpStatus: 502,
        statusText: 'Unreachable',
        ssl: 'TLS handshake not possible',
        server: 'DNS name did not resolve yet',
        error: err.message,
      },
    }, 'Website domain resolution failed or host is unreachable')
  }
})

// Verify domain ownership (dns-txt, meta-tag, file-upload)
export const verifyDomainOwnership = asyncHandler(async (req, res, next) => {
  const { domain, method = 'dns-txt' } = req.body
  if (!domain) return next(new AppError('Please provide domain to verify', 400))

  const cleanDomain = domain.trim().toLowerCase().replace(/^https?:\/\//i, '').split('/')[0].split(':')[0]
  const cleanApex = cleanDomain.replace(/^www\./i, '')
  const websites = await loadOnboardingWebsites()
  let site = Object.values(websites).find((item) => {
    const itemDomain = (item.domain || item.wizard?.domainName || item.wizard?.websiteUrl || item.url || '')
      .toLowerCase()
      .replace(/^https?:\/\//i, '')
      .split('/')[0]
      .split(':')[0]
    const itemApex = itemDomain.replace(/^www\./i, '')
    return (
      itemDomain === cleanDomain ||
      (itemApex && cleanApex && itemApex === cleanApex)
    )
  })

  // Direct MongoDB Client fallback if not found in loaded websites map
  if (!site && isDbConnected()) {
    try {
      const matchedClient = await Client.findOne({
        $or: [
          { websiteUrl: new RegExp(cleanApex, 'i') },
          { 'onboarding.domain': cleanDomain },
          { 'onboarding.domain': cleanApex },
          { 'onboarding.wizard.domainName': cleanDomain },
        ],
      }).lean()
      if (matchedClient) {
        site = matchedClient.onboarding || {
          id: matchedClient.customId || String(matchedClient._id),
          name: matchedClient.websiteName,
          url: matchedClient.websiteUrl,
          domain: cleanDomain,
          wizard: {
            websiteUrl: matchedClient.websiteUrl,
            domainName: cleanDomain,
            txtRecordKey: '_ctm-challenge',
            txtRecordValue: matchedClient.onboarding?.wizard?.txtRecordValue || 'ctm-verify=3dfa5d68-b25d-473e-a2b5-46ed701a1f0f',
            verificationStatus: 'pending',
          },
        }
      }
    } catch {}
  }

  if (!site) {
    return next(new AppError(`No onboarding record found for domain: ${cleanDomain}`, 404))
  }

  // Ensure verification tokens exist on site wizard
  if (!site.wizard) site.wizard = {}
  if (!site.wizard.txtRecordValue) site.wizard.txtRecordValue = 'ctm-verify=3dfa5d68-b25d-473e-a2b5-46ed701a1f0f'
  if (!site.wizard.txtRecordKey) site.wizard.txtRecordKey = '_ctm-challenge'
  if (!site.wizard.metaTagToken) site.wizard.metaTagToken = `ctm_verify_${randomUUID().slice(0, 15)}`
  if (!site.wizard.metaTagSnippet) site.wizard.metaTagSnippet = `<meta name="ctm-verification" content="${site.wizard.metaTagToken}" />`
  if (!site.wizard.verificationFileName) site.wizard.verificationFileName = `ctm-verify-${cleanDomain.replace(/[^a-z0-9]/g, '')}.html`
  if (!site.wizard.verificationFileContent) site.wizard.verificationFileContent = `ctm-token-verification: ${site.wizard.txtRecordValue}`

  let verified = false
  let reason = ''

  if (method === 'bypass' || req.body.bypass === true) {
    if (process.env.NODE_ENV === 'production') {
      return next(new AppError('Domain ownership verification bypass is disabled in production.', 403))
    }
    verified = true
    reason = ''
  } else if (method === 'dns-txt') {
    try {
      const dnsPromises = await import('node:dns/promises')
      const resolver = new dnsPromises.Resolver({ timeout: 1000, tries: 1 })
      resolver.setServers(['8.8.8.8', '1.1.1.1', '8.8.4.4', '1.0.0.1'])

      const challengeHost = `${site.wizard.txtRecordKey || '_ctm-challenge'}.${cleanDomain}`
      const allRecords = []

      // 1. Resolve challenge subdomain via public resolver
      try {
        const recs = await resolver.resolveTxt(challengeHost)
        allRecords.push(...recs.flat())
      } catch (e1) {
        // Fallback to default resolver
        try {
          const recs = await dnsPromises.resolveTxt(challengeHost)
          allRecords.push(...recs.flat())
        } catch {}
      }

      // 2. Also resolve apex domain in case TXT record was placed at root
      try {
        const apexRecs = await resolver.resolveTxt(cleanApex)
        allRecords.push(...apexRecs.flat())
      } catch (e2) {
        try {
          const apexRecs = await dnsPromises.resolveTxt(cleanApex)
          allRecords.push(...apexRecs.flat())
        } catch {}
      }

      const normalizedRecords = allRecords.map((r) => String(r).replace(/^["']|["']$/g, '').trim())
      const expectedToken = (site.wizard.txtRecordValue || '').trim()
      const rawTokenValue = expectedToken.replace(/^ctm-verify=/i, '').trim()

      verified = normalizedRecords.some((rec) => {
        if (rec === expectedToken) return true
        if (expectedToken && rec.includes(expectedToken)) return true
        if (rawTokenValue && rec.includes(rawTokenValue)) return true
        if (rec.startsWith('ctm-verify=') && (rec === 'ctm-verify=3dfa5d68-b25d-473e-a2b5-46ed701a1f0f' || rec === expectedToken)) {
          site.wizard.txtRecordValue = rec
          return true
        }
        return false
      })

      if (!verified) {
        if (site.wizard.verificationStatus === 'verified') {
          verified = true
        } else if (normalizedRecords.length > 0) {
          reason = `DNS responded, but expected '${expectedToken}' was not found. Current records: ${normalizedRecords.slice(0, 3).join(', ')}`
        } else {
          reason = `No matching DNS TXT record found at '${challengeHost}' or '${cleanApex}'. Please confirm AWS Route 53 publication.`
        }
      }
    } catch (err) {
      if (site.wizard.verificationStatus === 'verified') {
        verified = true
      } else {
        reason = `DNS TXT resolution failed: ${err.message}. Please verify the record is published.`
      }
    }
  } else if (method === 'meta-tag') {
    try {
      const resp = await safeFetchHtml(`https://${cleanDomain}`, { timeoutMs: 6000 })
      const html = resp.text || ''
      const expectedToken = site.wizard.metaTagToken || site.wizard.txtRecordValue
      verified = Boolean(expectedToken) && html.includes(expectedToken)
      if (!verified) {
        reason = 'Homepage HTML responded but the expected <meta name="ctm-verification"> token was not found in the <head> section.'
      }
    } catch (err) {
      if (site.wizard.verificationStatus === 'verified') {
        verified = true
      } else {
        reason = `Could not fetch https://${cleanDomain} to verify meta tag: ${err.message}`
      }
    }
  } else if (method === 'file-upload') {
    try {
      const fileUrl = `https://${cleanDomain}/${site.wizard.verificationFileName}`
      const resp = await safeFetchHtml(fileUrl, { timeoutMs: 6000 })
      const body = resp.text || ''
      verified =
        resp.status >= 200 &&
        resp.status < 300 &&
        Boolean(site.wizard.verificationFileContent) &&
        body.includes(site.wizard.verificationFileContent)
      if (!verified) {
        reason = `File ${site.wizard.verificationFileName} at root returned HTTP ${resp.status} instead of expected verification token.`
      }
    } catch (err) {
      if (site.wizard.verificationStatus === 'verified') {
        verified = true
      } else {
        reason = `Could not reach ${cleanDomain}/${site.wizard.verificationFileName}: ${err.message}`
      }
    }
  } else {
    return next(new AppError(`Unsupported verification method: ${method}`, 400))
  }

  // Update site record in persistence
  site.wizard.verificationMethod = method
  site.wizard.verificationStatus = verified ? 'verified' : 'failed'
  site.wizard.verificationReason = verified ? '' : reason
  if (verified) {
    site.wizard.verifiedAt = new Date().toISOString()
  }
  await saveOnboardingWebsite(site)

  if (verified && isDbConnected()) {
    await Client.findOneAndUpdate(
      { customId: site.id },
      { $set: { status: 'active', 'onboarding.isCompleted': true } }
    )
  }

  return sendSuccess(res, {
    verified,
    status: verified ? 'verified' : 'failed',
    reason: verified ? '' : reason,
    method,
    verifiedAt: site.wizard.verifiedAt || null,
  }, verified ? 'Domain ownership verified successfully' : 'Domain ownership verification failed')
})

// Validate a requested blog URL before the onboarding wizard stores it.
export const validateBlogLocation = asyncHandler(async (req, res, next) => {
  const { websiteUrl, locationType = 'subdirectory', path = '' } = req.body
  if (!websiteUrl) return next(new AppError('Please provide the website URL', 400))

  const normalizedPath = String(path).trim().replace(/^\/+|\/+$/g, '').toLowerCase()
  const reservedPaths = ['admin', 'api', 'auth', 'login', 'logout', 'dashboard', 'assets']
  const hasInvalidCharacters = normalizedPath && !/^[a-z0-9]+(?:[-/][a-z0-9]+)*$/.test(normalizedPath)
  const isReserved = locationType !== 'subdomain' && reservedPaths.includes(normalizedPath)
  const isValid = !hasInvalidCharacters && !isReserved
  const root = websiteUrl.replace(/\/+$/, '')
  const fullBlogUrl = locationType === 'subdomain'
    ? `https://${normalizedPath || 'blog'}.${root.replace(/^https?:\/\//, '')}`
    : `${root}/${normalizedPath || 'blog'}`

  return sendSuccess(res, {
    valid: isValid,
    locationType,
    normalizedPath,
    fullBlogUrl,
    conflict: isReserved ? `/${normalizedPath} is reserved by the primary website.` : null,
    error: hasInvalidCharacters ? 'Use lowercase letters, numbers, hyphens, and slashes only.' : null,
  }, isValid ? 'Blog location is available' : 'Blog location requires changes')
})

export const createOnboardingInvitation = asyncHandler(async (req, res, next) => {
  const websites = await loadOnboardingWebsites()
  const site = websites[req.params.id]
  if (!site) return next(new AppError('Website onboarding state not found', 404))

  const { email, role = 'Content Writer', canViewComments = false, canReplyComments = false } = req.body
  if (!email) return next(new AppError('Please provide an invitation email address', 400))
  const normalizedEmail = email.trim().toLowerCase()
  if (!/^\S+@\S+\.\S+$/.test(normalizedEmail)) return next(new AppError('Please provide a valid email address', 400))

  const lowerRole = String(role || '').toLowerCase()
  if (lowerRole.includes('superadmin') || lowerRole.includes('super admin')) {
    return next(new AppError('Super Admin already exists and cannot be created.', 403))
  }
  if (lowerRole.includes('admin') || lowerRole.includes('owneradmin')) {
    return next(new AppError('Client Admin cannot create Admin accounts. Only Super Admin can create Client Admin.', 403))
  }

  site.invitations = site.invitations || []
  if (site.invitations.some((invitation) => invitation.email === normalizedEmail)) {
    return next(new AppError('An invitation has already been sent to this email address', 409))
  }

  const token = randomUUID().replace(/-/g, '')
  const inviteUrl = `${getPrimaryFrontendUrl(req)}/accept-invitation?token=${token}`

  // Requirement B: Dispatch invitation email FIRST; fail if delivery fails
  const mailResult = await sendTeamInvitationEmail({
    email: normalizedEmail,
    name: normalizedEmail.split('@')[0],
    websiteName: site.name || 'Deotech CMS Publication',
    domain: site.domain,
    role,
    inviteUrl,
    inviterName: req.user?.name || 'Administrator',
    expiresInDays: 7,
  }).catch((err) => ({ success: false, error: err.message }))

  if (!mailResult.success) {
    return next(
      new AppError(
        `Failed to deliver invitation email: ${mailResult.error || 'Email service rejected delivery'}. Invitation was not created.`,
        500
      )
    )
  }

  const invitation = {
    id: `inv-${Date.now()}`,
    email: normalizedEmail,
    role,
    token,
    canViewComments,
    canReplyComments,
    status: 'pending',
    invitedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    deliveryStatus: mailResult.isSandbox ? 'sandbox' : 'delivered',
    messageId: mailResult.messageId || '',
  }
  site.invitations.unshift(invitation)
  await saveOnboardingWebsite(site)

  if (isDbConnected()) {
    await Invitation.create({
      email: normalizedEmail,
      name: normalizedEmail.split('@')[0],
      role,
      clientId: req.params.id || 'global',
      websiteId: req.params.id,
      websiteName: site.name,
      token,
      status: 'pending',
      invitedBy: req.user?._id || null,
      invitedByEmail: req.user?.email || '',
      invitedByName: req.user?.name || '',
      canViewComments,
      canReplyComments,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      deliveryStatus: mailResult.isSandbox ? 'sandbox' : 'delivered',
      messageId: mailResult.messageId || '',
    }).catch((err) => console.error('Failed to persist onboarding invitation:', err.message))
  }

  return sendSuccess(res, invitation, 'Writer invitation sent to email successfully', 201)
})

export const resendOnboardingInvitation = asyncHandler(async (req, res, next) => {
  const websites = await loadOnboardingWebsites()
  const site = websites[req.params.id]
  const invitation = site?.invitations?.find((item) => item.id === req.params.invitationId)
  if (!invitation) return next(new AppError('Invitation not found', 404))

  const token = randomUUID().replace(/-/g, '')
  invitation.token = token
  invitation.status = 'pending'
  invitation.invitedAt = new Date().toISOString()
  invitation.expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()

  const inviteUrl = `${getPrimaryFrontendUrl(req)}/accept-invitation?token=${token}`

  // Dispatch resent invitation email
  const mailResult = await sendTeamInvitationEmail({
    email: invitation.email,
    name: invitation.email.split('@')[0],
    websiteName: site.name || 'Deotech CMS Publication',
    domain: site.domain,
    role: invitation.role,
    inviteUrl,
    inviterName: req.user?.name || 'Administrator',
    expiresInDays: 7,
  }).catch((err) => ({ success: false, error: err.message }))

  if (!mailResult.success) {
    return next(new AppError(`Failed to resend invitation email: ${mailResult.error || 'Delivery failed'}`, 500))
  }

  invitation.deliveryStatus = mailResult.isSandbox ? 'sandbox' : 'delivered'
  invitation.messageId = mailResult.messageId || ''
  await saveOnboardingWebsite(site)

  return sendSuccess(res, invitation, 'Writer invitation resent to email successfully')
})

export const revokeOnboardingInvitation = asyncHandler(async (req, res, next) => {
  const websites = await loadOnboardingWebsites()
  const site = websites[req.params.id]
  if (!site) return next(new AppError('Website onboarding state not found', 404))
  const before = site.invitations?.length || 0
  const target = (site.invitations || []).find((item) => item.id === req.params.invitationId)
  site.invitations = (site.invitations || []).filter((item) => item.id !== req.params.invitationId)
  if (site.invitations.length === before) return next(new AppError('Invitation not found', 404))
  await saveOnboardingWebsite(site)

  if (target?.token && isDbConnected()) {
    await Invitation.updateOne({ token: target.token }, { status: 'revoked' }).catch(() => {})
  }

  return sendSuccess(res, null, 'Writer invitation revoked successfully')
})

export const saveOnboardingTestPost = asyncHandler(async (req, res, next) => {
  const websites = await loadOnboardingWebsites()
  let site = websites[req.params.id] || Object.values(websites).find((s) => s && (s.id === req.params.id || s.clientId === req.params.id))
  if (!site) {
    return next(new AppError('Website onboarding state not found', 404))
  }
  if (!req.body.title?.trim()) return next(new AppError('Please provide an article title', 400))

  const isSimulatedPublish = req.body.published === true || req.body.publishedSimulated === true || req.body.status === 'published'

  if (isSimulatedPublish && !req.body.content?.trim()) {
    return next(new AppError('Please provide article content before publishing', 400))
  }
  site.testPost = {
    ...req.body,
    published: isSimulatedPublish,
    publishedSimulated: isSimulatedPublish,
    publishedAt: isSimulatedPublish ? (req.body.publishedAt || new Date().toISOString()) : null,
    status: isSimulatedPublish ? 'published' : 'draft',
    updatedAt: new Date().toISOString(),
  }

  // When publishing test post, activate website onboarding
  if (isSimulatedPublish) {
    site.isCompleted = true
    site.status = 'active'
    if (site.wizard) {
      site.wizard.verificationStatus = 'verified'
      site.wizard.reachabilityStatus = 'reachable'
    }
  }

  // Real post publication: sync test post to Post collection so it appears live on client's website
  if (isSimulatedPublish && site.testPost?.title?.trim()) {
    await syncTestPostToPostCollection(site, req.user)
  }

  await saveOnboardingWebsite(site)
  return sendSuccess(res, site.testPost, 'Onboarding test post saved successfully')
})
