import fs from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import asyncHandler from '../utils/asyncHandler.js'
import AppError from '../utils/AppError.js'
import { sendSuccess, formatPostDate } from '../utils/helpers.js'
import { getUploadsRoot } from '../utils/uploadPath.js'
import store from '../services/store.js'
import Media from '../models/Media.js'
import { isDbConnected } from '../config/db.js'
import { isGlobalAdminUser, getAuthorizedClientIds, isClientAuthorizedForUser, resolveAuthorizedTargetClientId } from '../middleware/auth.js'

const uploadsRoot = getUploadsRoot()

async function unlinkLocalUpload(url) {
  if (!url || typeof url !== 'string') return
  const uploadIdx = url.indexOf('/uploads/')
  if (uploadIdx === -1) return
  const relFile = url.slice(uploadIdx + '/uploads/'.length).split('?')[0].split('#')[0]
  if (!relFile) return
  const resolved = path.resolve(uploadsRoot, relFile)
  if (!resolved.startsWith(uploadsRoot + path.sep)) return
  await fs.unlink(resolved).catch(() => {})
}

export function resolveMediaUrl(url, req) {
  if (!url || typeof url !== 'string') return url
  if (url.startsWith('data:') || url.startsWith('blob:')) return url

  // Check if it's an uploaded file
  const uploadIndex = url.indexOf('/uploads/')
  if (uploadIndex !== -1) {
    const uploadPath = url.substring(uploadIndex)
    const proto = req?.headers?.['x-forwarded-proto'] || req?.protocol || 'http'
    const host = req?.get ? req.get('host') : (req?.headers?.host || '')

    if (host) {
      return `${proto}://${host}${uploadPath}`
    }
    if (process.env.BACKEND_URL) {
      try {
        const origin = new URL(process.env.BACKEND_URL).origin
        return `${origin}${uploadPath}`
      } catch {}
    }
    return uploadPath
  }

  // If absolute external https URL (e.g. unsplash, cdn), leave it
  if (url.startsWith('https://') && !url.includes('cms-backend-3fdr.onrender.com')) {
    return url
  }

  return url
}

function normalizeMedia(item, req) {
  const m = item?.toObject ? item.toObject() : item
  const resolvedUrl = resolveMediaUrl(m.url, req)
  const resolvedThumb = resolveMediaUrl(m.thumb || m.url, req)

  return {
    ...m,
    id: m.customId || m.key || String(m._id || m.id),
    url: resolvedUrl,
    thumb: resolvedThumb,
  }
}

export const getMedia = asyncHandler(async (req, res, next) => {
  let { category = 'all', q, clientId } = req.query || {}
  if (!clientId && req.headers?.['x-client-id']) clientId = req.headers['x-client-id']
  const user = req.user

  const isGlobalAdmin = isGlobalAdminUser(user)
  if (user && !isGlobalAdmin) {
    if (!user.clientId) {
      return sendSuccess(res, [], 'Media items retrieved successfully')
    }
    const { allowed, clientId: resolved } = await resolveAuthorizedTargetClientId(user, clientId)
    if (!allowed) {
      return next(new AppError('Forbidden: You are not authorized to access media for this client.', 403))
    }
    clientId = resolved
  }

  if (isDbConnected()) {
    const filter = {}
    if (clientId && clientId !== 'all') filter.clientId = clientId
    if (category !== 'all') filter.category = category
    if (q) filter.name = { $regex: q, $options: 'i' }

    const items = await Media.find(filter).sort({ createdAt: -1 })
    return sendSuccess(res, items.map((item) => normalizeMedia(item, req)), 'Media items retrieved successfully')
  }

  if (process.env.NODE_ENV === 'production') {
    return next(new AppError('Database service is unavailable', 503))
  }

  let items = store.media.filter((item) => {
    if (clientId && clientId !== 'all' && item.clientId && item.clientId !== clientId) return false
    if (category !== 'all' && item.category !== category) return false
    if (q && !item.name.toLowerCase().includes(q.toLowerCase())) return false
    return true
  })

  return sendSuccess(res, items.map((item) => normalizeMedia(item, req)), 'Media items retrieved successfully')
})

export const uploadMedia = asyncHandler(async (req, res, next) => {
  if (!req.file && (!req.files || req.files.length === 0)) {
    return next(new AppError('No file uploaded', 400))
  }

  const user = req.user
  const isGlobalAdmin = isGlobalAdminUser(user)
  const requestedClientId = req.body?.clientId || req.headers?.['x-client-id']
  const { allowed, clientId: targetClientId } = await resolveAuthorizedTargetClientId(user, requestedClientId)
  if (!isGlobalAdmin && !allowed) {
    return next(new AppError('Forbidden: You are not authorized to upload media for this client.', 403))
  }

  const file = req.file || req.files[0]
  const isImage = file.mimetype.startsWith('image/')
  const isVideo = file.mimetype.startsWith('video/')
  const category = isImage ? 'images' : isVideo ? 'videos' : 'documents'

  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http'
  const host = req.get('host')
  const fileUrl = `${proto}://${host}/uploads/${category}/${file.filename}`
  const customId = Date.now()
  const key = `${category}-${Date.now()}`

  const mediaData = {
    customId,
    key,
    name: file.originalname,
    category,
    url: fileUrl,
    thumb: isImage ? fileUrl : '',
    mimeType: file.mimetype,
    size: file.size,
    date: formatPostDate(),
    duration: isVideo ? '0 : 00' : null,
    fileType: category === 'documents' ? file.originalname.split('.').pop() : null,
    clientId: targetClientId,
  }

  if (isDbConnected()) {
    const created = await Media.create(mediaData)
    return sendSuccess(res, normalizeMedia(created, req), 'File uploaded successfully', 201)
  }

  if (process.env.NODE_ENV === 'production') {
    return next(new AppError('Database service is unavailable', 503))
  }

  const newMedia = {
    id: customId,
    ...mediaData,
    createdAt: new Date().toISOString(),
  }
  store.media.unshift(newMedia)
  return sendSuccess(res, normalizeMedia(newMedia, req), 'File uploaded successfully', 201)
})

export const deleteMedia = asyncHandler(async (req, res, next) => {
  const { id } = req.params
  const user = req.user
  const isGlobalAdmin = isGlobalAdminUser(user)

  if (isDbConnected()) {
    const query = [{ key: id }, { customId: Number(id) || -1 }]
    if (id.match(/^[0-9a-fA-F]{24}$/)) query.unshift({ _id: id })

    const existing = await Media.findOne({ $or: query })
    if (!existing) {
      return next(new AppError('Media item not found', 404))
    }

    if (!isGlobalAdmin && user?.clientId && !(await isClientAuthorizedForUser(user, existing.clientId))) {
      return next(new AppError('Tenant Isolation: Cannot delete media outside your authorized websites.', 403))
    }

    await Media.findByIdAndDelete(existing._id)
    await unlinkLocalUpload(existing.url)
    return sendSuccess(res, null, 'Media item deleted successfully')
  }

  if (process.env.NODE_ENV === 'production') {
    return next(new AppError('Database service is unavailable', 503))
  }

  const item = store.media.find((m) => String(m.id) === String(id) || m.key === id)
  if (!item) {
    return next(new AppError('Media item not found', 404))
  }

  if (!isGlobalAdmin && user?.clientId && !(await isClientAuthorizedForUser(user, item.clientId))) {
    return next(new AppError('Tenant Isolation: Cannot delete media outside your authorized websites.', 403))
  }

  store.media = store.media.filter((m) => String(m.id) !== String(id) && m.key !== id)
  return sendSuccess(res, null, 'Media item deleted successfully')
})

export const batchDeleteMedia = asyncHandler(async (req, res, next) => {
  const { keys } = req.body
  if (!keys || !Array.isArray(keys)) {
    return next(new AppError('Please provide an array of keys to delete', 400))
  }

  const user = req.user
  const isGlobalAdmin = isGlobalAdminUser(user)

  if (isDbConnected()) {
    const numKeys = keys.map(k => Number(k)).filter(n => !isNaN(n))
    const filter = {
      $or: [
        { key: { $in: keys } },
        { customId: { $in: numKeys } },
      ],
    }
    if (!isGlobalAdmin && user?.clientId) {
      const authorizedIds = await getAuthorizedClientIds(user)
      filter.clientId = { $in: authorizedIds }
    }
    const itemsToDelete = await Media.find(filter).select('url').lean()
    await Media.deleteMany(filter)
    await Promise.all(itemsToDelete.map((it) => unlinkLocalUpload(it.url)))
    return sendSuccess(res, { deletedCount: itemsToDelete.length }, 'Media items deleted successfully')
  }

  if (process.env.NODE_ENV === 'production') {
    return next(new AppError('Database service is unavailable', 503))
  }

  const authorizedBatchIds = (!isGlobalAdmin && user?.clientId) ? await getAuthorizedClientIds(user) : null
  const keySet = new Set(keys)
  store.media = store.media.filter((item) => {
    if (authorizedBatchIds && !authorizedBatchIds.includes(String(item.clientId))) return true
    return !keySet.has(item.key) && !keySet.has(String(item.id))
  })

  return sendSuccess(res, { deletedCount: keys.length }, 'Media items deleted successfully')
})

export const renameMedia = asyncHandler(async (req, res, next) => {
  const { id } = req.params
  const { name } = req.body
  if (!name || !name.trim()) return next(new AppError('Please provide a media name', 400))

  const user = req.user
  const isGlobalAdmin = isGlobalAdminUser(user)

  if (isDbConnected()) {
    const query = [{ key: id }, { customId: Number(id) || -1 }]
    if (id.match(/^[0-9a-fA-F]{24}$/)) query.unshift({ _id: id })

    const existing = await Media.findOne({ $or: query })
    if (!existing) return next(new AppError('Media item not found', 404))

    if (!isGlobalAdmin && user?.clientId && !(await isClientAuthorizedForUser(user, existing.clientId))) {
      return next(new AppError('Tenant Isolation: Cannot rename media outside your authorized websites.', 403))
    }

    existing.name = name.trim()
    await existing.save()
    return sendSuccess(res, normalizeMedia(existing, req), 'Media item renamed successfully')
  }

  if (process.env.NODE_ENV === 'production') {
    return next(new AppError('Database service is unavailable', 503))
  }

  const item = store.media.find(
    (media) =>
      (String(media.id) === String(id) || media.key === id) &&
      (isGlobalAdminUser(req.user) || !req.user?.clientId || media.clientId === req.user.clientId)
  )
  if (!item) return next(new AppError('Media item not found', 404))

  item.name = name.trim()
  item.updatedAt = new Date().toISOString()
  return sendSuccess(res, normalizeMedia(item, req), 'Media item renamed successfully')
})

export const compressMedia = asyncHandler(async (req, res, next) => {
  const { id } = req.params
  const scopedClientId = req.user && !isGlobalAdminUser(req.user) ? req.user.clientId : null

  if (!isDbConnected()) {
    return next(new AppError('Database service is unavailable', 503))
  }

  const query = [{ key: id }, { customId: Number(id) || -1 }]
  if (id.match(/^[0-9a-fA-F]{24}$/)) query.unshift({ _id: id })
  const filter = { $or: query }
  if (scopedClientId) filter.clientId = scopedClientId

  const item = await Media.findOne(filter)
  if (!item) return next(new AppError('Media item not found', 404))
  if (item.category !== 'images') {
    return next(new AppError('Only image assets can be compressed to WebP.', 400))
  }

  const uploadIdx = String(item.url || '').indexOf('/uploads/')
  if (uploadIdx === -1) {
    return next(new AppError('Only locally uploaded files in /uploads can be compressed on the server.', 400))
  }

  const relUploadPath = String(item.url).substring(uploadIdx).replace(/^\/+/, '')
  const sourcePath = path.resolve(backendRoot, relUploadPath)
  const uploadsRoot = path.resolve(backendRoot, 'uploads')
  if (!sourcePath.startsWith(uploadsRoot)) {
    return next(new AppError('Invalid media file path.', 400))
  }

  const origStats = await fs.stat(sourcePath).catch(() => null)
  if (!origStats) {
    return next(new AppError('Source media file not found on disk.', 404))
  }

  const parsed = path.parse(sourcePath)
  const webpFilename = `${parsed.name}.webp`
  const destPath = path.join(parsed.dir, webpFilename)
  await sharp(sourcePath).webp({ quality: 80 }).toFile(destPath)
  const newStats = await fs.stat(destPath)
  if (destPath !== sourcePath) {
    await fs.unlink(sourcePath).catch(() => {})
  }

  const savingsPct = origStats.size > 0 ? Math.max(0, Math.round((1 - newStats.size / origStats.size) * 100)) : 0
  const newRelUrl = `/${path.relative(backendRoot, destPath).replace(/\\/g, '/')}`

  item.url = newRelUrl
  item.thumb = newRelUrl
  item.size = newStats.size
  item.mimeType = 'image/webp'
  item.compressionStatus = `WebP Compressed (-${savingsPct}%)`
  await item.save()

  return sendSuccess(res, normalizeMedia(item, req), `Image compressed to WebP (-${savingsPct}%)`)
})
