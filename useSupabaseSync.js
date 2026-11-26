import { useEffect, useRef, useState } from 'react'
import { supabase, isSupabaseReady } from './supabase'

// ============================================================
// Sync ข้อมูลแอป ↔ ตาราง app_data ของ Supabase (ใช้หลายเครื่องพร้อมกันได้)
//
// โครงสร้างตาราง (เหมือนเดิม ไม่ต้องแก้):
//   CREATE TABLE app_data (
//     key   TEXT PRIMARY KEY,
//     data  JSONB NOT NULL DEFAULT '[]',
//     updated_at TIMESTAMPTZ DEFAULT now()
//   );
//
// หลักการ (กันข้อมูลทับกันเมื่อหลายเครื่องแก้พร้อมกัน):
//   1. แต่ละ key จำ "base" = ค่าบน server ล่าสุดที่เครื่องนี้รู้ + updated_at ของมัน
//   2. ตอนบันทึก คำนวณเฉพาะสิ่งที่เครื่องนี้เปลี่ยน (diff ระหว่าง base กับ state)
//      เช่น เพิ่มบิล A, แก้บิล B, ลบบิล C — แทนการเขียนทับทั้ง array
//   3. เขียนแบบมีเงื่อนไข: UPDATE ... WHERE updated_at = <ค่าที่รู้>
//      ถ้าเครื่องอื่นบันทึกไปก่อนแล้ว (updated_at เปลี่ยน) จะไม่มีแถวถูกแก้
//      → โหลดค่าล่าสุดจาก server มา แล้วเอา "สิ่งที่เครื่องนี้เปลี่ยน" ไปวางทับ แล้วลองใหม่
//   4. รับการเปลี่ยนแปลงจากเครื่องอื่นผ่าน realtime + เช็คซ้ำทุก 20 วิ / ตอนกลับมาที่แอป
//      และรวมเข้ากับสิ่งที่ยังไม่ได้บันทึกในเครื่องนี้ (ไม่ทับงานที่กำลังพิมพ์)
//
// ถ้าสองเครื่องแก้ "เอกสารใบเดียวกัน" พร้อมกัน ใบนั้นจะได้ค่าของเครื่องที่บันทึกทีหลัง
// แต่เอกสารใบอื่นๆ จะไม่หายอีกต่อไป
// ============================================================

const TABLE = 'app_data'
const DEBOUNCE_MS = 1200
const POLL_MS = 20000
const MAX_RETRY = 6

// ---------- สถานะ sync แบบ global ----------
let __syncStatus = 'saved' // 'saving' | 'saved' | 'error'
const __statusListeners = new Set()
let __savingCount = 0
function setGlobalStatus(status) {
  __syncStatus = status
  __statusListeners.forEach((fn) => fn(status))
}

export function useSyncStatus() {
  const [status, setStatus] = useState(__syncStatus)
  useEffect(() => {
    __statusListeners.add(setStatus)
    return () => __statusListeners.delete(setStatus)
  }, [])
  return status
}

// ---------- ข้อมูลต่อ key ----------
// stores[key] = { base, updatedAt, exists, hasBase, lock: Promise, reg: { getState, setState } }
const stores = {}
function store(key) {
  if (!stores[key]) stores[key] = { base: undefined, updatedAt: null, exists: false, hasBase: false, lock: Promise.resolve(), reg: null }
  return stores[key]
}

// ให้งานของ key เดียวกันทำทีละงาน (save กับ รับข้อมูลจากเครื่องอื่น ไม่ชนกัน)
function runExclusive(key, fn) {
  const s = store(key)
  const next = s.lock.then(fn, fn)
  s.lock = next.catch(() => {})
  return next
}

const tsEqual = (a, b) => (a == null && b == null) || (!!a && !!b && Date.parse(a) === Date.parse(b))

// ============================================================
// diff / merge
// ============================================================
const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b)
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const isIdArray = (v) => Array.isArray(v) && v.every((x) => isPlainObject(x) && x.id != null && x.id !== '')
const isPrimitiveArray = (v) => Array.isArray(v) && v.every((x) => x === null || typeof x !== 'object')

// เก็บตัวแรกของแต่ละ id (กันข้อมูลบน server ที่มี id ซ้ำจากระบบเก่า)
function firstById(arr) {
  const m = new Map()
  for (const x of arr) if (!m.has(x.id)) m.set(x.id, x)
  return m
}

// คืน null ถ้าไม่มีอะไรเปลี่ยน
export function computeDiff(base, cur) {
  if (same(base, cur)) return null

  // array ของเอกสารที่มี id (บิล ลูกค้า ฯลฯ) → diff ราย id
  if (isIdArray(cur) && (base === undefined || isIdArray(base))) {
    const baseMap = firstById(base || [])
    const curMap = firstById(cur)
    const upserts = []
    for (const [id, item] of curMap) {
      if (!baseMap.has(id) || !same(baseMap.get(id), item)) upserts.push(item)
    }
    const deletes = []
    for (const id of baseMap.keys()) if (!curMap.has(id)) deletes.push(id)
    // บน server มี id ซ้ำค้างจากระบบเก่า → ต้องเขียนใหม่เพื่อเก็บกวาด (applyDiff ตัดตัวซ้ำให้)
    const baseHasDup = Array.isArray(base) && baseMap.size !== base.length
    if (upserts.length === 0 && deletes.length === 0 && !baseHasDup) return null
    return { kind: 'items', upserts, deletes }
  }

  // array ของค่าธรรมดา (เช่น หน่วยสินค้า) → เพิ่ม/ลบเป็นรายค่า
  if (isPrimitiveArray(cur) && Array.isArray(base) && isPrimitiveArray(base)) {
    const adds = cur.filter((x) => !base.includes(x))
    const removes = base.filter((x) => !cur.includes(x))
    if (adds.length === 0 && removes.length === 0) {
      return { kind: 'replace', value: cur } // แค่สลับลำดับ
    }
    return { kind: 'values', adds, removes }
  }

  // object (เช่น ตั้งค่ากิจการ) → diff รายช่อง
  if (isPlainObject(cur) && isPlainObject(base)) {
    const set = {}
    const unset = []
    for (const k of Object.keys(cur)) if (!(k in base) || !same(base[k], cur[k])) set[k] = cur[k]
    for (const k of Object.keys(base)) if (!(k in cur)) unset.push(k)
    if (Object.keys(set).length === 0 && unset.length === 0) return null
    return { kind: 'fields', set, unset }
  }

  return { kind: 'replace', value: cur }
}

export function applyDiff(target, d) {
  if (!d) return target
  if (d.kind === 'replace') return d.value

  if (d.kind === 'items') {
    const src = Array.isArray(target) ? target : []
    const del = new Set(d.deletes)
    const up = new Map(d.upserts.map((x) => [x.id, x]))
    const seen = new Set()
    const out = []
    for (const x of src) {
      if (!x || x.id == null) { out.push(x); continue }
      if (seen.has(x.id)) continue // ตัด id ซ้ำ
      seen.add(x.id)
      if (del.has(x.id)) continue
      out.push(up.has(x.id) ? up.get(x.id) : x)
    }
    for (const x of d.upserts) if (!seen.has(x.id)) out.push(x)
    return out
  }

  if (d.kind === 'values') {
    const src = Array.isArray(target) ? target : []
    const out = src.filter((x) => !d.removes.includes(x))
    for (const x of d.adds) if (!out.includes(x)) out.push(x)
    return out
  }

  if (d.kind === 'fields') {
    const out = isPlainObject(target) ? { ...target } : {}
    for (const k of d.unset) delete out[k]
    Object.assign(out, d.set)
    return out
  }
  return target
}

// รวมการเปลี่ยนแปลงในเครื่องที่ยังไม่ได้บันทึก (oldBase → cur) เข้ากับค่าใหม่จาก server
function rebase(serverValue, oldBase, cur) {
  return applyDiff(serverValue, computeDiff(oldBase, cur))
}

// ============================================================
// โหลด
// ============================================================

// โหลดทุก key ครั้งเดียวตอนเปิดแอป — คืน null ถ้าโหลดไม่สำเร็จ
export async function loadAllFromSupabase() {
  if (!isSupabaseReady) return {}
  let res
  try {
    res = await supabase.from(TABLE).select('key, data, updated_at')
  } catch (e) {
    console.error('loadAllFromSupabase error:', e)
    return null
  }
  const { data, error } = res
  if (error || !data) {
    console.error('loadAllFromSupabase error:', error)
    return null
  }
  const result = {}
  for (const row of data) {
    result[row.key] = row.data ?? []
    // จำ base ตามค่าบน server "ดิบๆ" — ถ้าแอปแก้ข้อมูลตอนโหลด (เช่น เปลี่ยนเลขที่ซ้ำ)
    // ส่วนที่แก้จะถูกมองเป็นการเปลี่ยนแปลงของเครื่องนี้และถูกบันทึกขึ้นไปเอง
    const s = store(row.key)
    s.base = row.data ?? []
    s.updatedAt = row.updated_at
    s.exists = true
    s.hasBase = true
  }
  return result
}

async function fetchRow(key) {
  const { data, error } = await supabase.from(TABLE).select('data, updated_at').eq('key', key).maybeSingle()
  if (error) throw error
  return data // null = ยังไม่มีแถว
}

// ============================================================
// บันทึก
// ============================================================
async function writeConditional(key, value, s) {
  const newTs = new Date().toISOString()
  if (s.exists) {
    let q = supabase.from(TABLE).update({ data: value, updated_at: newTs }).eq('key', key)
    q = s.updatedAt ? q.eq('updated_at', s.updatedAt) : q.is('updated_at', null)
    const { data, error } = await q.select('updated_at')
    if (error) throw error
    if (data && data.length === 1) return data[0].updated_at
    return null // มีเครื่องอื่นบันทึกไปก่อน
  }
  const { data, error } = await supabase
    .from(TABLE)
    .insert({ key, data: value, updated_at: newTs })
    .select('updated_at')
  if (error) {
    if (error.code === '23505') return null // มีเครื่องอื่นสร้างแถวไปก่อน
    throw error
  }
  return data?.[0]?.updated_at || newTs
}

async function saveKey(key) {
  const s = store(key)
  const reg = s.reg
  if (!reg || !s.hasBase) return true

  const cur = reg.getState()
  const myChanges = computeDiff(s.base, cur)
  if (!myChanges) return true

  __savingCount++
  setGlobalStatus('saving')
  try {
    let serverValue = s.base
    let merged = false
    for (let attempt = 0; attempt < MAX_RETRY; attempt++) {
      const target = applyDiff(serverValue, myChanges)
      const newTs = await writeConditional(key, target, s)
      if (newTs) {
        s.base = target
        s.updatedAt = newTs
        s.exists = true
        if (merged) {
          // ได้ข้อมูลของเครื่องอื่นมาด้วย → อัปเดตหน้าจอ โดยเก็บสิ่งที่ผู้ใช้พิมพ์เพิ่มระหว่างบันทึกไว้
          reg.setState((c) => rebase(target, cur, c))
        }
        return true
      }
      // ชนกับเครื่องอื่น → โหลดค่าล่าสุดแล้ว merge ใหม่
      const row = await fetchRow(key)
      if (row) {
        serverValue = row.data ?? []
        s.updatedAt = row.updated_at
        s.exists = true
      } else {
        serverValue = undefined
        s.exists = false
      }
      merged = true
    }
    throw new Error('บันทึกไม่สำเร็จหลังลองหลายครั้ง (มีการแก้ไขจากเครื่องอื่นถี่เกินไป)')
  } finally {
    __savingCount--
  }
}

// ใช้ภายใน: สั่งบันทึก key นี้ทันที (ต่อคิวกับงานอื่นของ key เดียวกัน)
const __failedKeys = new Set() // key ที่บันทึกไม่สำเร็จ — จะลองใหม่อัตโนมัติ
function saveNow(key) {
  return runExclusive(key, () => saveKey(key))
    .then((ok) => {
      __failedKeys.delete(key)
      if (__savingCount === 0 && __failedKeys.size === 0) setGlobalStatus('saved')
      return ok
    })
    .catch((e) => {
      console.error(`save error [${key}]:`, e)
      __failedKeys.add(key)
      setGlobalStatus('error')
      return false
    })
}

// ยังเก็บชื่อเดิมไว้เผื่อมีโค้ดเรียกใช้ — ตอนนี้ "บันทึก state ปัจจุบันของ key นั้นทันที"
// (ค่า records ที่ส่งมาไม่ถูกใช้แล้ว เพื่อไม่ให้เขียนทับทั้งตารางด้วยข้อมูลบางส่วน)
export function saveToSupabase(key /*, records */) {
  if (!isSupabaseReady) return Promise.resolve(false)
  return saveNow(key)
}

// ============================================================
// รับการเปลี่ยนแปลงจากเครื่องอื่น
// ============================================================
function pullKey(key) {
  return runExclusive(key, async () => {
    const s = store(key)
    if (!s.reg || !s.hasBase) return
    const row = await fetchRow(key)
    if (!row) return
    if (tsEqual(row.updated_at, s.updatedAt)) return // ไม่มีอะไรใหม่ (หรือเป็นของเราเอง)
    const oldBase = s.base
    const serverValue = row.data ?? []
    s.base = serverValue
    s.updatedAt = row.updated_at
    s.exists = true
    // เอาค่าใหม่จาก server + สิ่งที่เครื่องนี้แก้แต่ยังไม่ได้บันทึก
    s.reg.setState((c) => rebase(serverValue, oldBase, c))
  }).catch((e) => console.warn(`pull error [${key}]:`, e))
}

// เช็คแบบเบาๆ ว่า key ไหนเปลี่ยน (ดึงแค่ key + updated_at) แล้วค่อยโหลดเฉพาะ key นั้น
async function pollChanged() {
  if (!isSupabaseReady) return
  const { data, error } = await supabase.from(TABLE).select('key, updated_at')
  if (error || !data) return
  await Promise.all(
    data
      .filter((r) => stores[r.key]?.reg && stores[r.key].hasBase && !tsEqual(r.updated_at, stores[r.key].updatedAt))
      .map((r) => pullKey(r.key))
  )
}

// โหลดข้อมูลล่าสุดของทุก key แล้ว merge กับงานที่ยังไม่บันทึก (ใช้กับปุ่ม "โหลดข้อมูลล่าสุด")
export async function refreshAllFromSupabase() {
  if (!isSupabaseReady) return false
  try {
    await pollChanged()
    return true
  } catch (e) {
    console.error('refresh error:', e)
    return false
  }
}

let __watcherStarted = false
function startWatcher() {
  if (__watcherStarted || !isSupabaseReady) return
  __watcherStarted = true

  // realtime (ต้องเปิด Realtime ให้ตาราง app_data ใน Supabase — ถ้าไม่เปิด ระบบยังใช้การเช็คทุก 20 วิแทน)
  try {
    supabase
      .channel('app-data-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: TABLE }, (payload) => {
        const key = payload.new?.key || payload.old?.key
        if (!key || !stores[key]) return
        if (tsEqual(payload.new?.updated_at, stores[key].updatedAt)) return
        pullKey(key) // โหลดจาก DB ใหม่ (ไม่ใช้ payload ตรงๆ เพราะข้อมูลใหญ่อาจถูกตัด)
      })
      .subscribe()
  } catch (e) {
    console.warn('realtime subscribe failed:', e)
  }

  setInterval(() => {
    __failedKeys.forEach((k) => saveNow(k)) // ลองบันทึกที่ค้างอยู่ใหม่
    if (document.visibilityState === 'visible') pollChanged().catch(() => {})
  }, POLL_MS)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') pollChanged().catch(() => {})
  })
  window.addEventListener('online', () => {
    pollChanged().catch(() => {})
    Object.keys(stores).forEach((k) => saveNow(k)) // ส่งของที่ค้างตอนเน็ตหลุด
  })
}

// ============================================================
// Hook หลัก
// ============================================================
export function useSupabaseSync(key, state, setState, loaded) {
  const debounceRef = useRef(null)
  const pendingRef = useRef(false)
  const stateRef = useRef(state)
  stateRef.current = state

  // ลงทะเบียนให้ส่วน sync อ่าน/เขียน state ของ key นี้ได้
  useEffect(() => {
    const s = store(key)
    s.reg = { getState: () => stateRef.current, setState }
    return () => { if (s.reg && s.reg.setState === setState) s.reg = null }
  }, [key, setState])

  useEffect(() => {
    if (!loaded || !isSupabaseReady) return
    const s = store(key)
    // key ที่ยังไม่มีบน server: ถือค่าเริ่มต้นตอนนี้เป็น base (ไม่อัปโหลดค่า default ไปทับใคร)
    if (!s.hasBase) {
      s.base = stateRef.current
      s.hasBase = true
      s.exists = false
    }
    startWatcher()
  }, [key, loaded])

  useEffect(() => {
    if (!loaded || !isSupabaseReady) return
    const s = store(key)
    if (!s.hasBase) return
    if (!computeDiff(s.base, state)) { pendingRef.current = false; return } // ไม่มีอะไรต้องบันทึก

    clearTimeout(debounceRef.current)
    pendingRef.current = true
    debounceRef.current = setTimeout(() => {
      pendingRef.current = false
      saveNow(key)
    }, DEBOUNCE_MS)
    return () => clearTimeout(debounceRef.current)
  }, [key, loaded, state])

  // สลับแอป/ปิดแท็บก่อนครบเวลา → บันทึกทันที
  useEffect(() => {
    if (!isSupabaseReady) return
    const flush = () => {
      if (!pendingRef.current) return
      pendingRef.current = false
      clearTimeout(debounceRef.current)
      saveNow(key)
    }
    const onVisibility = () => { if (document.visibilityState === 'hidden') flush() }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', flush)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', flush)
    }
  }, [key])
}
