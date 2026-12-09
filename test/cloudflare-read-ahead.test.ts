import assert from 'node:assert/strict'
import { test } from 'node:test'
import type * as Contracts from '../src/Contracts.ts'
import * as Lease from '../src/cloudflare/internal/Lease.ts'
import * as RemoteSql from '../src/cloudflare/internal/RemoteSql.ts'

const bytes = (...values: number[]) => Uint8Array.from(values).buffer

function host(readAhead: Lease.ReadAhead[]) {
  const sent: Lease.read.Request[] = []
  const sql = RemoteSql.readOnly(
    {
      async sqlRead(request) {
        sent.push(request)
        return { kind: 'rows', rows: [[['remote']]] }
      },
    },
    { readAhead, valueLimit: 1024 },
  )
  return { sent, sql }
}

test('a read-only host answers a read it read ahead once, then over sqlRead', async () => {
  const { sent, sql } = host([
    { kind: 'log', rows: [[['ahead']]], shared: false, statements: [['SELECT ?1', 'a']] },
  ])
  assert.deepEqual(await sql.transaction('log', 'format', [['SELECT ?1', 'a']], 'read'), [
    [['ahead']],
  ])
  assert.equal(sent.length, 0)
  assert.deepEqual(await sql.transaction('log', 'format', [['SELECT ?1', 'a']], 'read'), [
    [['remote']],
  ])
  assert.equal(sent.length, 1)
})

test('a shared read-ahead answer serves every identical read, matched by bytes', async () => {
  const { sent, sql } = host([
    { kind: 'log', rows: [[['body']]], shared: true, statements: [['SELECT ?1', bytes(1, 2)]] },
  ])
  for (let i = 0; i < 3; i++)
    assert.deepEqual(await sql.transaction('log', 'mws_template', [['SELECT ?1', bytes(1, 2)]]), [
      [['body']],
    ])
  assert.equal(sent.length, 0)
  await sql.transaction('log', 'mws_template', [['SELECT ?1', bytes(1, 3)]])
  assert.equal(sent.length, 1)
})

test('a read that differs from the read ahead in kind, text or parameter types goes over sqlRead', async () => {
  const { sent, sql } = host([
    { kind: 'log', rows: [[['ahead']]], shared: true, statements: [['SELECT ?1', '1']] },
  ])
  await sql.transaction('store', 'x', [['SELECT ?1', '1']], 'read')
  await sql.transaction('log', 'x', [['SELECT ?1 ', '1']], 'read')
  await sql.transaction('log', 'x', [['SELECT ?1', 1]], 'read')
  await sql.transaction('log', 'x', [['SELECT ?1', '1'], ['SELECT 2']], 'read')
  assert.equal(sent.length, 4)
  await assert.rejects(sql.transaction('log', 'x', [['SELECT ?1', '1']], 'write'))
})

function writer(readAhead: Lease.ReadAhead[] | undefined) {
  const sent: Lease.transaction.Request[] = []
  const sql = RemoteSql.create(
    {
      async sqlTransaction(request) {
        sent.push(request)
        return { kind: 'rows', rows: [[['remote']]] }
      },
    },
    { epoch: 1, readAhead, valueLimit: 1024 },
  )
  return { sent, sql }
}

test('a writer answers its open reads from the read ahead until its first write', async () => {
  const { sent, sql } = writer([
    { kind: 'log', rows: [[['ahead']]], shared: true, statements: [['SELECT ?1', bytes(1)]] },
  ])
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await sql.transaction('log', 'format', [['SELECT ?1', bytes(1)]], 'read'), [
      [['ahead']],
    ])
  assert.equal(sent.length, 0)
  await sql.transaction('log', 'mws_gate', [['INSERT 1']], 'write')
  assert.equal(sent[0]!.open_reads, undefined)
  assert.deepEqual(await sql.transaction('log', 'format', [['SELECT ?1', bytes(1)]], 'read'), [
    [['remote']],
  ])
  assert.equal(sent.length, 2)
})

test('a writer that missed an open read sends every open read with its first write', async () => {
  const { sent, sql } = writer([
    { kind: 'log', rows: [[['ahead']]], shared: true, statements: [['SELECT 1']] },
  ])
  await sql.transaction('log', 'a', [['SELECT 1']], 'read')
  await sql.transaction('log', 'b', [['SELECT ?1', Uint8Array.of(7, 8)]], 'read')
  await sql.transaction('log', 'b', [['SELECT ?1', bytes(7, 8)]], 'read')
  assert.equal(sent.length, 2)
  await sql.transaction('log', 'mws_gate', [['INSERT 1']], 'write')
  assert.deepEqual(
    sent[2]!.open_reads?.map((read) => read.statements[0]![0]),
    ['SELECT 1', 'SELECT ?1'],
  )
  await sql.transaction('log', 'mws_gate', [['INSERT 2']], 'write')
  assert.equal(sent[3]!.open_reads, undefined)
})

test('a writer given no read ahead sends no open reads', async () => {
  const { sent, sql } = writer(undefined)
  await sql.transaction('log', 'a', [['SELECT 1']], 'read')
  await sql.transaction('log', 'mws_gate', [['INSERT 1']], 'write')
  assert.equal(sent[1]!.open_reads, undefined)
})

test('an open read list packs and runs again with its byte parameters', () => {
  const packed = Lease.packOpenReads([
    { kind: 'log', statements: [['SELECT ?1, ?2, ?3', bytes(0, 255), 'x', null]] },
  ])!
  const ran: Contracts.Statement[][] = []
  const ahead = Lease.openReadAhead(
    {
      storage: undefined as never,
      transaction(_kind, _operation, statements) {
        ran.push(statements)
        if (ran.length > 1) throw new Error('no such table')
        return [[['row']]]
      },
    },
    packed,
  )
  assert.deepEqual(new Uint8Array(ran[0]![0]![1] as ArrayBuffer), Uint8Array.of(0, 255))
  assert.deepEqual(ran[0]![0]!.slice(2), ['x', null])
  assert.deepEqual(ahead[0]!.rows, [[['row']]])
  assert.equal(Lease.packOpenReads([]), undefined)
})

test('readAhead skips oversized live gate blobs when they exceed maxBytes', () => {
  const bigBody = new Uint8Array(2048).fill(7).buffer
  const executedSql: string[] = []
  const store: Lease.transaction.Store = {
    storage: undefined as never,
    transaction(_kind, _operation, statements) {
      for (const [sql] of statements) executedSql.push(sql)
      return statements.map(([sql]) => {
        if (sql.includes('nanocode_formats')) return [['1']]
        if (sql.includes('sqlite_master')) return [['1']]
        if (sql.includes('FROM mws_root WHERE id')) return [['42']]
        if (sql.includes('COALESCE(SUM(length(g.body)), 0)')) return [[8192]]
        if (sql.includes('COALESCE(SUM(length(body)), 0)')) return [[8192]]
        if (sql.includes('FROM mws_gate')) return [['1', bigBody]]
        if (sql.includes('FROM mws_template')) return []
        return []
      })
    },
  }
  const tables = new Set(['mws_gate', 'mws_root', 'mws_template', 'nanocode_formats'])
  const ahead = Lease.readAhead(store, {
    maxBytes: 1024,
    session_id: 'sess-large',
    tables,
  })
  // Oversized live gates and templates must not even be fetched into DO memory
  assert.equal(
    executedSql.some((sql) => sql.includes('SELECT CAST(g.id - m.slot')),
    false,
  )
  assert.equal(
    executedSql.some((sql) => sql.includes('SELECT digest, body FROM mws_template WHERE length')),
    false,
  )
  // Small metadata reads (format, records, root) are still included
  assert.ok(ahead.length >= 3)
})

test('openReadAhead skips learned gate body reads and oversized results above maxBytes', () => {
  const packed = Lease.packOpenReads([
    { kind: 'log', statements: [['SELECT id, body FROM mws_gate ORDER BY id']] },
    { kind: 'log', statements: [['SELECT 1']] },
  ])!
  const executedSql: string[] = []
  const store: Lease.transaction.Store = {
    storage: undefined as never,
    transaction(_kind, _operation, statements) {
      for (const [sql] of statements) executedSql.push(sql)
      return statements.map(([sql]) => {
        if (sql.includes('COALESCE(SUM(length(body)), 0)')) return [[10_000]]
        if (sql === 'SELECT 1') return [[1]]
        return [['unexpected', new Uint8Array(10_000).buffer]]
      })
    },
  }
  const ahead = Lease.openReadAhead(store, packed, { maxBytes: 1024 })
  assert.equal(executedSql.includes('SELECT id, body FROM mws_gate ORDER BY id'), false)
  assert.equal(ahead.length, 1)
  assert.deepEqual(ahead[0]!.rows, [[[1]]])
})
