import mongoose from 'mongoose'
import { POST_STATUS } from '../config/constants.js'
import { normalizeScheduledDate } from '../utils/helpers.js'

const postSchema = new mongoose.Schema(
  {
    customId: {
      type: String,
      unique: true,
      sparse: true,
    },
    title: {
      type: String,
      required: [true, 'Please provide a post title'],
      trim: true,
      maxlength: [250, 'Title cannot exceed 250 characters'],
    },
    slug: {
      type: String,
      required: [true, 'Please provide a slug'],
      trim: true,
      lowercase: true,
      index: true,
    },
    excerpt: {
      type: String,
      trim: true,
      default: '',
    },
    metaTitle: {
      type: String,
      trim: true,
      maxlength: [160, 'Meta title cannot exceed 160 characters'],
      default: '',
    },
    metaDescription: {
      type: String,
      trim: true,
      maxlength: [320, 'Meta description cannot exceed 320 characters'],
      default: '',
    },
    canonicalUrl: {
      type: String,
      trim: true,
      default: '',
    },
    content: {
      type: String,
      required: [true, 'Please provide content for the post'],
      default: '',
    },
    category: {
      type: String,
      default: '',
      index: true,
    },
    tags: {
      type: [String],
      default: [],
      index: true,
    },
    author: {
      type: String,
      default: 'Admin',
    },
    authorRole: {
      type: String,
      default: 'Author',
    },
    authorAvatar: {
      type: String,
      default: '',
    },
    authorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    featuredImage: {
      type: String,
      default: '',
    },
    status: {
      type: String,
      enum: Object.values(POST_STATUS),
      default: POST_STATUS.DRAFT,
      index: true,
    },
    scheduledDate: {
      type: Date,
      default: null,
      index: true,
      set: (val) => (val ? normalizeScheduledDate(val) : null),
    },
    publishedAt: {
      type: Date,
      default: null,
      index: true,
    },
    publishingLock: {
      lockedAt: { type: Date, default: null },
      lockedBy: { type: String, default: null },
      leaseToken: { type: String, default: null },
      leaseExpiresAt: { type: Date, default: null },
    },
    date: {
      type: String,
      default: () => new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
    },
    readTime: {
      type: String,
      default: '4 min read',
    },
    featured: {
      type: Boolean,
      default: false,
    },
    views: {
      type: Number,
      default: 0,
    },
    clientId: {
      type: String,
      default: null,
      index: true,
    },
    reviewNotes: {
      type: String,
      default: '',
    },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      transform: (doc, ret) => {
        ret.id = ret.customId || String(ret._id)
        delete ret.__v
        return ret
      },
    },
    toObject: {
      virtuals: true,
      transform: (doc, ret) => {
        ret.id = ret.customId || String(ret._id)
        delete ret.__v
        return ret
      },
    },
  }
)

postSchema.index({ status: 1, scheduledDate: 1 })
postSchema.index({ 'publishingLock.leaseToken': 1 })

export const Post = mongoose.model('Post', postSchema)
export default Post
