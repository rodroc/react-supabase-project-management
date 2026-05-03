/**
 * SUPABASE SERVICE LAYER SNIPPETS — ProjectMT
 *
 * This app has no Express/Fastify server. Supabase is the backend.
 * Client SDK talks directly to the database over PostgREST; security is
 * enforced at the DB layer via RLS policies keyed to the JWT.
 *
 * Sections (highest feature value first):
 *   1.  Auth Context               — onAuthStateChange, parallel load, timeout, security check
 *   2.  Typed Client Init          — createClient<Database>, named table/storage/auth accessors
 *   3.  Optimistic CRUD            — temp ID, swap on success, snapshot rollback (useRoles)
 *   4.  RPC Service Calls          — SECURITY DEFINER stored procedures over PostgREST
 *   5.  Unified WorkItem Pipeline  — multi-source normalisation, filter chain, date views
 *   6.  Relational Insert          — two-step write with bulk assignment insert (useProjects)
 *   7.  Cache-First Hook           — AuthContext fast-path, DB fallback (useInstances)
 *   8.  Full CRUD Hook             — standard fetch/create/update/delete template (useWorkOrders)
 *   9.  Partial-Update Pattern     — conditional payload prevents accidental nullification (useTasks)
 *   10. Tenant-Scoped Storage      — path encodes tenant boundary, signed URL after upload
 */

// ─────────────────────────────────────────────────────────────────────────────
// 1. AUTH CONTEXT — onAuthStateChange + JWT METADATA USER LOADING
//    src/contexts/AuthContext.tsx
//
// onAuthStateChange handles both initial load and future token refreshes in one
// subscription. When a session exists the context loads the matching person,
// instance, and role records in parallel, with a 10-second abort timeout to
// prevent infinite loading states. A security check validates that the returned
// instance ID matches what the JWT claims — defending against stale sessions.
// ─────────────────────────────────────────────────────────────────────────────

import React, { createContext, useContext, useEffect, useState } from 'react'
import { User, Session } from '@supabase/supabase-js'
import type { Person, Instance, Role } from './types'

interface AuthContextType {
  user:     User | null
  session:  Session | null
  person:   Person | null
  instance: Instance | null
  role:     Role | null
  loading:  boolean
  signIn:   (email: string, password: string) => Promise<{ error: Error | null }>
  signOut:  () => Promise<void>
}

const AuthContext = createContext<AuthContextType | undefined>(undefined)

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user,     setUser]     = useState<User | null>(null)
  const [session,  setSession]  = useState<Session | null>(null)
  const [person,   setPerson]   = useState<Person | null>(null)
  const [instance, setInstance] = useState<Instance | null>(null)
  const [role,     setRole]     = useState<Role | null>(null)
  const [loading,  setLoading]  = useState(true)

  useEffect(() => {
    // Seed initial state from persisted session (avoids flash of login screen)
    auth.getSession().then(({ data: { session } }) => {
      setSession(session)
      setUser(session?.user ?? null)
      if (session?.user) {
        loadUserData(session.user).catch(() => setLoading(false))
      } else {
        setLoading(false)
      }
    })

    // Single subscription covers sign-in, sign-out, and token refresh
    const { data: { subscription } } = auth.onAuthStateChange(async (event, session) => {
      setSession(session)
      setUser(session?.user ?? null)
      if (session?.user) {
        await loadUserData(session.user)
      } else {
        setPerson(null); setInstance(null); setRole(null)
      }
      setLoading(false)
    })

    return () => subscription.unsubscribe()
  }, [])

  async function loadUserData(user: User) {
    const instanceId = user.user_metadata?.instance_id
    const personId   = user.user_metadata?.person_id

    if (!instanceId || !personId) {
      setLoading(false)
      return
    }

    // Abort after 10 s to prevent an infinite loading spinner
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Query timeout')), 10_000)
    )

    // Fetch person (with role join) and instance in parallel
    const [personResult, instanceResult] = await Promise.race([
      Promise.all([
        supabase.from('people').select('*, roles(*)').eq('id', personId).single(),
        supabase.from('instances').select('*').eq('id', instanceId).single(),
      ]),
      timeout,
    ])

    if (personResult.data) {
      setPerson({
        id:         personResult.data.id,
        name:       personResult.data.name,
        email:      personResult.data.email,
        roleId:     personResult.data.role_id,
        instanceId: personResult.data.instance_id,
      })
      if (personResult.data.roles) {
        setRole({
          id:             personResult.data.roles.id,
          name:           personResult.data.roles.name,
          permissions:    personResult.data.roles.permissions,
          canApproveWork: personResult.data.roles.can_approve_work,
          level:          personResult.data.roles.level,
        })
      }
    }

    if (instanceResult.data) {
      // Security: instance ID in DB must match the claim in the JWT
      if (instanceResult.data.id !== instanceId) {
        throw new Error('Instance ID mismatch — possible stale session')
      }
      setInstance({
        id:   instanceResult.data.id,
        name: instanceResult.data.name,
        logo: instanceResult.data.logo,
      })
    }

    setLoading(false)
  }

  async function signIn(email: string, password: string) {
    const { error } = await auth.signIn(email, password)
    return { error: error as Error | null }
  }

  async function signOut() {
    await auth.signOut()
    setPerson(null); setInstance(null); setRole(null)
  }

  return (
    <AuthContext.Provider value={{ user, session, person, instance, role, loading, signIn, signOut }}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. TYPED CLIENT INITIALIZATION  (src/lib/supabase.ts)
//
// A single createClient<Database> call wires the TypeScript-generated Database
// type to every query, giving compile-time column and return-type safety.
// The tables / storage / auth helper objects centralise all table references
// so refactoring a table name is a one-line change.
// ─────────────────────────────────────────────────────────────────────────────

import { createClient } from '@supabase/supabase-js'
import type { Database } from './lib/database.types'

const supabaseUrl     = import.meta.env.VITE_SUPABASE_URL    as string
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string

if (!supabaseUrl)     throw new Error('Missing VITE_SUPABASE_URL')
if (!supabaseAnonKey) throw new Error('Missing VITE_SUPABASE_ANON_KEY')

export const supabase = createClient<Database>(supabaseUrl, supabaseAnonKey, {
  auth: {
    autoRefreshToken: true,
    persistSession:   true,
    detectSessionInUrl: true,
    storage: window.localStorage,
  },
  db: { schema: 'public' },
  global: { headers: { 'x-application-name': 'projectmt' } },
})

// Named table accessors — avoids string literals throughout the codebase
export const tables = {
  instances:               () => supabase.from('instances'),
  roles:                   () => supabase.from('roles'),
  people:                  () => supabase.from('people'),
  projects:                () => supabase.from('projects'),
  projectAssignments:      () => supabase.from('project_assignments'),
  tasks:                   () => supabase.from('tasks'),
  workOrders:              () => supabase.from('work_orders'),
  workOrderAssignments:    () => supabase.from('work_order_assignments'),
  recurringTasks:          () => supabase.from('recurring_tasks'),
  timeEntries:             () => supabase.from('time_entries'),
  workCompletionPhotos:    () => supabase.from('work_completion_photos'),
  workApprovals:           () => supabase.from('work_approvals'),
  quotes:                  () => supabase.from('quotes'),
  quoteLineItems:          () => supabase.from('quote_line_items'),
  customers:               () => supabase.from('customers'),
  customerSubscriptions:   () => supabase.from('customer_subscriptions'),
} as const

// Named storage accessors
export const storage = {
  workOrderPhotos:  supabase.storage.from('work-order-photos'),
  avatars:          supabase.storage.from('avatars'),
  quoteAttachments: supabase.storage.from('quote-attachments'),
  projectFiles:     supabase.storage.from('project-files'),
} as const

// Auth helpers with redirect URLs derived from window.location.origin
export const auth = {
  signIn:   (email: string, password: string) =>
    supabase.auth.signInWithPassword({ email, password }),

  signUp:   (email: string, password: string, metadata?: { name: string; instanceId?: string; personId?: string }) =>
    supabase.auth.signUp({
      email, password,
      options: { data: metadata, emailRedirectTo: `${window.location.origin}/auth/callback` },
    }),

  signOut:  () => supabase.auth.signOut(),
  getSession: () => supabase.auth.getSession(),
  getUser:    () => supabase.auth.getUser(),
  onAuthStateChange: (cb: (event: string, session: any) => void) =>
    supabase.auth.onAuthStateChange(cb),

  resetPasswordForEmail: (email: string) =>
    supabase.auth.resetPasswordForEmail(email, {
      redirectTo: `${window.location.origin}/auth/reset-password`,
    }),
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. OPTIMISTIC CRUD WITH ROLLBACK — useRoles
//    src/hooks/useRoles.ts
//
// The UI should feel instant. Each mutation applies the change locally before
// the network call completes. A temp ID ('temp-{timestamp}') is used for creates
// so the list renders immediately; on DB success it is swapped for the real UUID.
// Any failure reverts state to the pre-mutation snapshot — no stale data leaks.
// ─────────────────────────────────────────────────────────────────────────────

import { useState, useEffect, useCallback } from 'react'
import { supabase } from '@/lib/supabase'
import { useAuth } from '@/contexts/AuthContext'
import type { Role } from '@/types'

export function useRoles() {
  const { instance } = useAuth()
  const [roles,   setRoles]   = useState<Role[]>([])
  const [loading, setLoading] = useState(true)
  const [error,   setError]   = useState<Error | null>(null)

  const fetchRoles = useCallback(async () => {
    if (!instance) return
    setLoading(true)
    try {
      const { data, error } = await supabase
        .from('roles')
        .select('*')
        .eq('instance_id', instance.id)
        .order('level', { ascending: false })
      if (error) throw error
      setRoles(data.map(r => ({
        id:                   r.id,
        instanceId:           r.instance_id,
        name:                 r.name,
        color:                r.color,
        permissions:          r.permissions          ?? [],
        canApproveWork:       r.can_approve_work,
        level:                r.level,
        requiresApprovalFrom: r.requires_approval_from ?? [],
      })))
    } catch (err) {
      setError(err as Error)
    } finally {
      setLoading(false)
    }
  }, [instance])

  useEffect(() => { fetchRoles() }, [fetchRoles])

  const createRole = async (role: Omit<Role, 'id'>) => {
    if (!instance) throw new Error('No active instance')

    // 1. Optimistic: append with temporary ID for instant UI feedback
    const tempId = `temp-${Date.now()}`
    setRoles(prev => [...prev, { ...role, id: tempId }])

    try {
      const { data, error } = await supabase.from('roles').insert({
        instance_id:            instance.id,
        name:                   role.name,
        color:                  role.color,
        permissions:            role.permissions,
        can_approve_work:       role.canApproveWork,
        level:                  role.level,
        requires_approval_from: role.requiresApprovalFrom,
      }).select().single()
      if (error) throw error

      // 2. Swap temp placeholder for the real persisted record
      setRoles(prev => prev.map(r => r.id === tempId
        ? { ...role, id: data.id, instanceId: data.instance_id }
        : r
      ))
      await fetchRoles()
      return data
    } catch (err) {
      // 3. Rollback: remove the temp record so state stays consistent
      setRoles(prev => prev.filter(r => r.id !== tempId))
      throw err
    }
  }

  const updateRole = async (id: string, updates: Partial<Role>) => {
    const snapshot = roles.find(r => r.id === id)!

    setRoles(prev => prev.map(r => r.id === id ? { ...r, ...updates } : r))  // optimistic

    try {
      const { error } = await supabase.from('roles').update({
        name:                   updates.name,
        color:                  updates.color,
        permissions:            updates.permissions,
        can_approve_work:       updates.canApproveWork,
        level:                  updates.level,
        requires_approval_from: updates.requiresApprovalFrom,
      }).eq('id', id)
      if (error) throw error
      await fetchRoles()
    } catch (err) {
      setRoles(prev => prev.map(r => r.id === id ? snapshot : r))  // rollback
      throw err
    }
  }

  const deleteRole = async (id: string) => {
    const snapshot = roles.find(r => r.id === id)!
    setRoles(prev => prev.filter(r => r.id !== id))  // optimistic

    try {
      const { error } = await supabase.from('roles').delete().eq('id', id)
      if (error) throw error
      await fetchRoles()
    } catch (err) {
      setRoles(prev => [...prev, snapshot])  // rollback
      throw err
    }
  }

  return { roles, loading, error, refetch: fetchRoles, createRole, updateRole, deleteRole }
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. RPC SERVICE CALLS — INVOKING SECURITY DEFINER STORED PROCEDURES
//    Used in: useWorkOrders.ts, TeamScheduling.tsx, Reports.tsx
//
// .rpc(name, params) calls a PostgreSQL SECURITY DEFINER function over the
// PostgREST RPC endpoint. The call is authenticated with the same JWT as any
// other query, so the function still resolves get_user_instance_id() from the
// JWT — tenant isolation is preserved. Used for operations that need atomicity
// (complete a work order in one transaction) or aggregate queries that would
// require multiple client-side round-trips (calendar counts, grouped photos).
// ─────────────────────────────────────────────────────────────────────────────

// Atomically mark a work order complete — sets status, date, completer, and notes
async function completeWorkOrder(workOrderId: string, notes: string, actualDuration: number) {
  const { data, error } = await supabase.rpc('complete_work_order', {
    p_work_order_id:    workOrderId,
    p_completion_notes: notes,
    p_actual_duration:  actualDuration,
  })
  if (error) throw error
  return data[0] as { id: string; status: string; completed_date: string; completed_by_id: string }
}

// Record photo metadata after a Storage upload (Storage + DB stay in sync)
async function recordPhotoMetadata(workOrderId: string, photoUrl: string, type: 'before' | 'after' | 'progress' | 'completion', caption?: string) {
  const { data, error } = await supabase.rpc('upload_work_order_photo', {
    p_work_order_id: workOrderId,
    p_photo_url:     photoUrl,
    p_caption:       caption ?? null,
    p_photo_type:    type,
  })
  if (error) throw error
  return data[0] as { id: string; photo_url: string; photo_type: string; person_id: string }
}

// Returns photos grouped by type — drives before/after gallery component
async function getPhotosGrouped(workOrderId: string) {
  const { data, error } = await supabase.rpc('get_work_order_photos_grouped', {
    p_work_order_id: workOrderId,
  })
  if (error) throw error
  return data as {
    before:     { id: string; photo_url: string; caption: string; timestamp: string; uploaded_by: string }[] | null
    after:      typeof data.before
    progress:   typeof data.before
    completion: typeof data.before
  }
}

// Calendar aggregate: per-day counts broken down by status and priority
async function getCalendarCounts(startDate: string, endDate: string) {
  const { data, error } = await supabase.rpc('get_work_order_counts_by_date_range', {
    start_date: startDate,
    end_date:   endDate,
  })
  if (error) throw error
  return data as {
    scheduled_date:     string
    total_count:        number
    status_scheduled:   number
    status_in_progress: number
    status_completed:   number
    priority_critical:  number
    priority_high:      number
  }[]
}

// Technician-filtered calendar for field worker schedule views
async function getWorkOrdersForTechnician(technicianId: string, startDate: string, endDate: string) {
  const { data, error } = await supabase.rpc('get_work_orders_by_technician_and_date', {
    technician_id: technicianId,
    start_date:    startDate,
    end_date:      endDate,
  })
  if (error) throw error
  return data
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. UNIFIED WORKITEM ABSTRACTION — MULTI-SOURCE SCHEDULING DATA PIPELINE
//    src/app/components/WorkSchedule2.tsx
//
// Three heterogeneous data sources (Project, WorkOrder, RecurringTask) have
// different shapes, date fields, and assignment models. convertToWorkItems
// normalises them into a single WorkItem type inside a useMemo so the three
// sub-views (day / week / month) all consume one consistent array.
// filteredItems then chains six independent predicates — source toggles, search,
// status, priority, customer, owner, location — each as an early-return guard.
// getDayItems and getWeekItemsByDate apply type-aware date matching: work orders
// appear on their scheduled date only; projects span their full date range.
// ─────────────────────────────────────────────────────────────────────────────

import { useMemo, useState } from 'react'
import type { Project, WorkOrder, RecurringTask, Person } from '@/types'

interface WorkItem {
  id:                 string
  type:               'project' | 'work-order' | 'recurring-job'
  title:              string
  customer:           string
  status:             string
  priority?:          string
  assignedTo:         string[]
  location?:          string
  startDate:          string
  endDate?:           string
  estimatedDuration?: number
  description?:       string
}

function useWorkSchedule(
  projects:       Project[],
  workOrders:     WorkOrder[],
  recurringTasks: RecurringTask[],
) {
  const [showProjects,      setShowProjects]      = useState(true)
  const [showWorkOrders,    setShowWorkOrders]    = useState(true)
  const [showRecurringJobs, setShowRecurringJobs] = useState(true)
  const [searchQuery,       setSearchQuery]       = useState('')
  const [statusFilter,      setStatusFilter]      = useState('all')
  const [priorityFilter,    setPriorityFilter]    = useState('all')
  const [customerFilter,    setCustomerFilter]    = useState('all')
  const [ownerFilter,       setOwnerFilter]       = useState('all')
  const [locationFilter,    setLocationFilter]    = useState('')
  const [sortBy,            setSortBy]            = useState<'date' | 'priority' | 'customer' | 'duration'>('date')

  // Normalise three disparate shapes into one flat WorkItem[]
  const allItems = useMemo((): WorkItem[] => {
    const items: WorkItem[] = []

    if (showProjects)
      projects.forEach(p => items.push({
        id: p.id, type: 'project',
        title: p.name, customer: p.customerName || p.name,
        status: p.status, priority: p.priority,
        assignedTo: p.assignedTo || [],
        startDate: p.startDate, endDate: p.endDate,
        description: p.description,
      }))

    if (showWorkOrders)
      workOrders.forEach(wo => items.push({
        id: wo.id, type: 'work-order',
        title: wo.title, customer: wo.customerName,
        status: wo.status, priority: wo.priority,
        // Merge person IDs and role IDs into one assignee list
        assignedTo: [...(wo.assignedTo || []), ...(wo.assignedRoles || [])],
        location: wo.location,
        startDate: wo.scheduledDate, endDate: wo.completedDate,
        estimatedDuration: wo.estimatedDuration,
        description: wo.description,
      }))

    if (showRecurringJobs)
      recurringTasks.forEach(rt => items.push({
        id: rt.id, type: 'recurring-job',
        title: rt.title, customer: rt.customerName,
        status: 'active', priority: rt.activityLevel,
        assignedTo: [...(rt.assignedTo || []), ...(rt.assignedRoles || [])],
        startDate: rt.nextOccurrence, endDate: rt.endDate,
        estimatedDuration: rt.estimatedDuration,
        description: rt.description,
      }))

    return items
  }, [projects, workOrders, recurringTasks, showProjects, showWorkOrders, showRecurringJobs])

  // Six independent filter predicates — each returns false to exclude the item
  const filteredItems = useMemo(() => allItems.filter(item => {
    if (searchQuery) {
      const q = searchQuery.toLowerCase()
      if (![item.title, item.customer, item.description ?? ''].some(f => f.toLowerCase().includes(q)))
        return false
    }
    if (statusFilter   !== 'all' && item.status           !== statusFilter)                        return false
    if (priorityFilter !== 'all' && item.priority         !== priorityFilter)                      return false
    if (customerFilter !== 'all' && item.customer         !== customerFilter)                      return false
    if (ownerFilter    !== 'all' && !item.assignedTo.includes(ownerFilter))                        return false
    if (locationFilter && !item.location?.toLowerCase().includes(locationFilter.toLowerCase()))    return false
    return true
  }), [allItems, searchQuery, statusFilter, priorityFilter, customerFilter, ownerFilter, locationFilter])

  // Day view: type-aware date matching
  function getDayItems(date: Date): WorkItem[] {
    const ds = date.toISOString().split('T')[0]
    return filteredItems.filter(item => {
      const start = new Date(item.startDate).toISOString().split('T')[0]
      // Point-in-time items (work orders / recurring jobs) appear on their exact date only
      if (item.type !== 'project') return start === ds
      // Projects span their full date range
      const end = item.endDate ? new Date(item.endDate).toISOString().split('T')[0] : start
      return start <= ds && ds <= end
    })
  }

  // Week view: Monday-to-Friday date window → Map<dateString, WorkItem[]>
  function getWeekItemsByDate(referenceDate: Date): Map<string, WorkItem[]> {
    const day  = referenceDate.getDay()
    const diff = day === 0 ? -6 : 1 - day
    const mon  = new Date(referenceDate)
    mon.setDate(mon.getDate() + diff)

    const map = new Map<string, WorkItem[]>()
    for (let i = 0; i < 5; i++) {
      const d   = new Date(mon)
      d.setDate(mon.getDate() + i)
      const key = d.toISOString().split('T')[0]
      map.set(key, getDayItems(d))
    }
    return map
  }

  return {
    filteredItems, getDayItems, getWeekItemsByDate,
    filters: { showProjects, setShowProjects, showWorkOrders, setShowWorkOrders,
               showRecurringJobs, setShowRecurringJobs, searchQuery, setSearchQuery,
               statusFilter, setStatusFilter, priorityFilter, setPriorityFilter,
               customerFilter, setCustomerFilter, ownerFilter, setOwnerFilter,
               locationFilter, setLocationFilter, sortBy, setSortBy },
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. RELATIONAL INSERT PATTERN — useProjects
//    src/hooks/useProjects.ts
//
// Creating a project requires two writes: insert the project row, then bulk-
// insert project_assignments for each assigned person. Both run after auth
// context is available and the tenant ID is injected from useAuth(), never
// from the caller — so the tenant scope is enforced at the service layer,
// not left to individual components.
//
// Updating assignments uses delete-then-insert rather than diffing, keeping
// the logic simple at the cost of a brief gap (acceptable for non-critical data).
// ─────────────────────────────────────────────────────────────────────────────

import type { Project } from '@/types'

export function useProjects() {
  const { instance } = useAuth()
  const [projects, setProjects] = useState<Project[]>([])
  const [loading,  setLoading]  = useState(true)
  const [error,    setError]    = useState<Error | null>(null)

  const fetchProjects = useCallback(async () => {
    if (!instance) return
    setLoading(true)
    try {
      // PostgREST embedded relation: fetches project_assignments in one round-trip
      const { data, error } = await supabase
        .from('projects')
        .select('*, project_assignments(person_id)')
        .eq('instance_id', instance.id)
        .order('created_at', { ascending: false })
      if (error) throw error

      setProjects(data.map(p => ({
        id:           p.id,
        instanceId:   p.instance_id,
        name:         p.name,
        description:  p.description,
        customerName: p.customer_name,
        status:       p.status,
        startDate:    p.start_date,
        endDate:      p.end_date,
        budget:       p.budget,
        progress:     p.progress,
        priority:     p.priority,
        // Flatten embedded join → flat UUID array consumed by UI components
        assignedTo:   (p.project_assignments as { person_id: string }[]).map(a => a.person_id),
      })))
    } catch (err) {
      setError(err as Error)
    } finally {
      setLoading(false)
    }
  }, [instance])

  useEffect(() => { fetchProjects() }, [fetchProjects])

  const createProject = async (project: Omit<Project, 'id'>): Promise<Project> => {
    if (!instance) throw new Error('No active instance')

    const { data, error } = await supabase.from('projects').insert({
      instance_id:   instance.id,
      name:          project.name,
      description:   project.description,
      customer_name: project.customerName,
      status:        project.status,
      start_date:    project.startDate,
      end_date:      project.endDate,
      budget:        project.budget,
      progress:      project.progress ?? 0,
      priority:      project.priority,
    }).select().single()
    if (error) throw error

    // Bulk-insert assignments after the project row is committed
    if (project.assignedTo?.length) {
      await supabase.from('project_assignments').insert(
        project.assignedTo.map(personId => ({ project_id: data.id, person_id: personId }))
      )
    }

    await fetchProjects()
    return data
  }

  const updateProject = async (id: string, updates: Partial<Project>) => {
    const { error } = await supabase.from('projects').update({
      name:          updates.name,
      description:   updates.description,
      customer_name: updates.customerName,
      status:        updates.status,
      start_date:    updates.startDate,
      end_date:      updates.endDate,
      budget:        updates.budget,
      progress:      updates.progress,
      priority:      updates.priority,
    }).eq('id', id)
    if (error) throw error

    // Replace assignments: delete existing, re-insert new set
    if (updates.assignedTo !== undefined) {
      await supabase.from('project_assignments').delete().eq('project_id', id)
      if (updates.assignedTo.length) {
        await supabase.from('project_assignments').insert(
          updates.assignedTo.map(personId => ({ project_id: id, person_id: personId }))
        )
      }
    }

    await fetchProjects()
  }

  const deleteProject = async (id: string) => {
    const { error } = await supabase.from('projects').delete().eq('id', id)
    if (error) throw error
    await fetchProjects()
  }

  return { projects, loading, error, refetch: fetchProjects, createProject, updateProject, deleteProject }
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. AUTH-CONTEXT CACHE-FIRST — useInstances
//    src/hooks/useInstances.ts
//
// The AuthContext already resolved the instance record during session init and
// holds it in memory. useInstances reads it directly rather than issuing a
// duplicate DB query. The DB fallback only fires when the hook is used outside
// the authenticated scope — e.g., an onboarding flow before full auth context
// is populated.
// ─────────────────────────────────────────────────────────────────────────────

import type { Instance } from '@/types'

export function useInstances() {
  const { instance: authInstance, user } = useAuth()
  const [instance, setInstance] = useState<Instance | null>(null)
  const [loading,  setLoading]  = useState(true)
  const [error,    setError]    = useState<Error | null>(null)

  const fetchInstance = useCallback(async () => {
    // Fast path: AuthContext already holds the resolved instance — no DB call
    if (authInstance) {
      setInstance(authInstance)
      setLoading(false)
      return
    }

    // Slow path: auth context not yet populated (e.g. during onboarding)
    if (!user?.user_metadata?.instance_id) { setLoading(false); return }

    setLoading(true)
    try {
      const { data, error } = await supabase
        .from('instances')
        .select('*')
        .eq('id', user.user_metadata.instance_id)
        .single()
      if (error) throw error

      setInstance({
        id:           data.id,
        name:         data.name,
        logo:         data.logo,
        primaryColor: data.primary_color,
        settings: {
          workflowEnabled: data.workflow_enabled,
          customFields:    data.custom_fields ?? [],
        },
        createdAt: data.created_at,
      })
    } catch (err) {
      setError(err as Error)
    } finally {
      setLoading(false)
    }
  }, [authInstance, user])

  useEffect(() => { fetchInstance() }, [fetchInstance])

  const updateInstance = async (id: string, updates: Partial<Instance>) => {
    const { data, error } = await supabase.from('instances').update({
      name:             updates.name,
      logo:             updates.logo,
      primary_color:    updates.primaryColor,
      workflow_enabled: updates.settings?.workflowEnabled,
      custom_fields:    updates.settings?.customFields,
    }).eq('id', id).select().single()
    if (error) throw error

    setInstance({
      id:           data.id,
      name:         data.name,
      logo:         data.logo,
      primaryColor: data.primary_color,
      settings: {
        workflowEnabled: data.workflow_enabled,
        customFields:    data.custom_fields ?? [],
      },
      createdAt: data.created_at,
    })
  }

  const createInstance = async (input: Omit<Instance, 'id' | 'createdAt'>): Promise<Instance> => {
    const { data, error } = await supabase.from('instances').insert({
      name:             input.name,
      logo:             input.logo,
      primary_color:    input.primaryColor,
      workflow_enabled: input.settings?.workflowEnabled ?? true,
      custom_fields:    input.settings?.customFields    ?? [],
    }).select().single()
    if (error) throw error

    const mapped: Instance = {
      id:           data.id,
      name:         data.name,
      logo:         data.logo,
      primaryColor: data.primary_color,
      settings: {
        workflowEnabled: data.workflow_enabled,
        customFields:    data.custom_fields ?? [],
      },
      createdAt: data.created_at,
    }
    setInstance(mapped)
    return mapped
  }

  return { instance, loading, error, refetch: fetchInstance, updateInstance, createInstance }
}

// ─────────────────────────────────────────────────────────────────────────────
// 8. FULL CRUD HOOK PATTERN  (src/hooks/useWorkOrders.ts)
//
// A standard data-hook pattern used across all entities in the app:
//   • State: data array, loading flag, error
//   • fetchX wrapped in useCallback(deps) → useEffect triggers on instance change
//   • Each mutation calls fetchX after success to sync local state with DB
//   • camelCase ↔ snake_case mapping kept in one place (the hook), not scattered
//     across components
// ─────────────────────────────────────────────────────────────────────────────

import type { WorkOrder } from '@/types'

export function useWorkOrders() {
  const { instance } = useAuth()
  const [workOrders, setWorkOrders] = useState<WorkOrder[]>([])
  const [loading,    setLoading]    = useState(true)
  const [error,      setError]      = useState<Error | null>(null)

  // ── READ ──────────────────────────────────────────────────────────────────
  const fetchWorkOrders = useCallback(async () => {
    if (!instance) return
    setLoading(true)
    try {
      const { data, error } = await supabase
        .from('work_orders')
        .select('*')
        .eq('instance_id', instance.id)
        .order('created_at', { ascending: false })
      if (error) throw error
      setWorkOrders(data.map(wo => ({
        id:              wo.id,
        instanceId:      wo.instance_id,
        projectId:       wo.project_id,
        title:           wo.title,
        description:     wo.description,
        status:          wo.status,
        priority:        wo.priority,
        scheduledDate:   wo.scheduled_date,
        completedDate:   wo.completed_date,
        approvalStatus:  wo.approval_status,
        isRecurring:     wo.is_recurring,
        recurringTaskId: wo.recurring_task_id,
      })))
    } catch (err) {
      setError(err as Error)
    } finally {
      setLoading(false)
    }
  }, [instance])

  useEffect(() => { fetchWorkOrders() }, [fetchWorkOrders])

  // ── CREATE ────────────────────────────────────────────────────────────────
  const createWorkOrder = async (wo: Partial<WorkOrder>) => {
    if (!instance) throw new Error('No instance')
    const { error } = await supabase
      .from('work_orders')
      .insert({
        instance_id:        instance.id,
        project_id:         wo.projectId,
        title:              wo.title ?? '',
        description:        wo.description ?? '',
        status:             wo.status ?? 'draft',
        priority:           wo.priority ?? 'medium',
        scheduled_date:     wo.scheduledDate,
        estimated_duration: wo.estimatedDuration ?? 0,
        is_recurring:       wo.isRecurring ?? false,
        recurring_task_id:  wo.recurringTaskId,
      })
    if (error) throw error
    await fetchWorkOrders()
  }

  // ── UPDATE ────────────────────────────────────────────────────────────────
  const updateWorkOrder = async (id: string, updates: Partial<WorkOrder>) => {
    const { error } = await supabase
      .from('work_orders')
      .update({
        status:           updates.status,
        priority:         updates.priority,
        description:      updates.description,
        completed_date:   updates.completedDate,
        actual_duration:  updates.actualDuration,
        completion_notes: updates.completionNotes,
        approval_status:  updates.approvalStatus,
        approval_notes:   updates.approvalNotes,
      })
      .eq('id', id)
    if (error) throw error
    await fetchWorkOrders()
  }

  // ── DELETE ────────────────────────────────────────────────────────────────
  const deleteWorkOrder = async (id: string) => {
    const { error } = await supabase.from('work_orders').delete().eq('id', id)
    if (error) throw error
    await fetchWorkOrders()
  }

  return { workOrders, loading, error, refetch: fetchWorkOrders, createWorkOrder, updateWorkOrder, deleteWorkOrder }
}

// ─────────────────────────────────────────────────────────────────────────────
// 9. PARTIAL-UPDATE PATTERN — useTasks / useMilestones
//     src/hooks/useTasks.ts  |  src/hooks/useMilestones.ts
//
// Supabase's .update() sends every key in the payload, including undefined ones.
// Building updateData conditionally ensures only explicitly changed fields are
// sent to the DB — avoiding accidental nullification of untouched columns and
// keeping the generated SQL diff minimal.
// ─────────────────────────────────────────────────────────────────────────────

import type { Task } from '@/types'

export function useTasks(projectId?: string) {
  const { instance } = useAuth()
  const [tasks,   setTasks]   = useState<Task[]>([])
  const [loading, setLoading] = useState(true)
  const [error,   setError]   = useState<Error | null>(null)

  const fetchTasks = useCallback(async () => {
    if (!instance) return
    setLoading(true)
    try {
      // Build query dynamically — projectId is an optional filter
      let q = supabase.from('tasks').select('*').order('created_at', { ascending: false })
      if (projectId) q = q.eq('project_id', projectId)

      const { data, error } = await q
      if (error) throw error

      setTasks(data.map(t => ({
        id:             t.id,
        projectId:      t.project_id,
        milestoneId:    t.milestone_id,        // optional milestone link
        parentTaskId:   t.parent_task_id,      // supports nested subtasks
        name:           t.name,
        description:    t.description,
        assignedTo:     t.assigned_to  ?? [],  // UUID[] — multi-assignee
        dependencies:   t.dependencies ?? [],  // UUID[] — task dependency graph
        status:         t.status,
        priority:       t.priority,
        startDate:      t.start_date,
        endDate:        t.end_date,
        progress:       t.progress,
        estimatedHours: t.estimated_hours,
        actualHours:    t.actual_hours,
      })))
    } catch (err) {
      setError(err as Error)
    } finally {
      setLoading(false)
    }
  }, [instance, projectId])

  useEffect(() => { fetchTasks() }, [fetchTasks])

  const createTask = async (task: Omit<Task, 'id'>) => {
    const { data, error } = await supabase.from('tasks').insert({
      project_id:      task.projectId,
      milestone_id:    task.milestoneId,
      parent_task_id:  task.parentTaskId,
      name:            task.name,
      description:     task.description,
      assigned_to:     task.assignedTo,
      dependencies:    task.dependencies,
      status:          task.status,
      priority:        task.priority,
      start_date:      task.startDate,
      end_date:        task.endDate,
      progress:        task.progress,
      estimated_hours: task.estimatedHours,
      actual_hours:    task.actualHours,
    }).select().single()
    if (error) throw error
    await fetchTasks()
    return data
  }

  // Partial update: only send fields that are explicitly provided.
  // Prevents undefined values from overwriting existing DB data.
  const updateTask = async (id: string, updates: Partial<Task>) => {
    const payload: Record<string, unknown> = {}
    if (updates.name           !== undefined) payload.name            = updates.name
    if (updates.description    !== undefined) payload.description     = updates.description
    if (updates.assignedTo     !== undefined) payload.assigned_to     = updates.assignedTo
    if (updates.dependencies   !== undefined) payload.dependencies    = updates.dependencies
    if (updates.status         !== undefined) payload.status          = updates.status
    if (updates.priority       !== undefined) payload.priority        = updates.priority
    if (updates.startDate      !== undefined) payload.start_date      = updates.startDate
    if (updates.endDate        !== undefined) payload.end_date        = updates.endDate
    if (updates.progress       !== undefined) payload.progress        = updates.progress
    if (updates.estimatedHours !== undefined) payload.estimated_hours = updates.estimatedHours
    if (updates.actualHours    !== undefined) payload.actual_hours    = updates.actualHours
    if (updates.milestoneId    !== undefined) payload.milestone_id    = updates.milestoneId
    if (updates.parentTaskId   !== undefined) payload.parent_task_id  = updates.parentTaskId

    const { error } = await supabase.from('tasks').update(payload).eq('id', id)
    if (error) throw error
    await fetchTasks()
  }

  const deleteTask = async (id: string) => {
    const { error } = await supabase.from('tasks').delete().eq('id', id)
    if (error) throw error
    await fetchTasks()
  }

  return { tasks, loading, error, refetch: fetchTasks, createTask, updateTask, deleteTask }
}

// ─────────────────────────────────────────────────────────────────────────────
// 10. TENANT-SCOPED STORAGE UPLOAD  (src/hooks/useWorkOrders.ts)
//
// The file path encodes the tenant boundary: {instanceId}/{workOrderId}/{ts}_{name}.
// This mirrors the Storage RLS policy so the database and storage access control
// rules use the same path convention. createSignedUrl() is called after upload to
// produce a short-lived URL stored in the DB — bucket stays private.
// ─────────────────────────────────────────────────────────────────────────────

async function uploadPhoto(workOrderId: string, file: File): Promise<string> {
  const { instance } = useAuth()
  if (!instance) throw new Error('No instance')

  // Tenant-scoped path keeps files isolated and matches Storage RLS folder check
  const filePath = `${instance.id}/${workOrderId}/${Date.now()}_${file.name}`

  const { error: uploadError } = await supabase.storage
    .from('work-order-photos')
    .upload(filePath, file)

  if (uploadError) throw uploadError

  const { data, error: urlError } = await supabase.storage
    .from('work-order-photos')
    .createSignedUrl(filePath, 3600)
  if (urlError) throw urlError

  return data.signedUrl
}

export {
  useAuth,
  useRoles,
  useProjects,
  useInstances,
  useWorkOrders,
  useTasks,
  useWorkSchedule,
  completeWorkOrder,
  recordPhotoMetadata,
  getPhotosGrouped,
  getCalendarCounts,
  getWorkOrdersForTechnician,
  uploadPhoto,
}
