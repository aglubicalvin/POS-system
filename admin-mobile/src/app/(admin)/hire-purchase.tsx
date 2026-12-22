import { useCallback, useEffect, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { formatPeso } from '@/lib/summary';
import { contractCountdown, listHirePurchase, listHirePurchasePayments, type HirePurchaseContract } from '@/lib/phase43';

type Installment = { hp_payment_id: string; amount: number; due_date: string; paid_at: string | null; status: string };
export default function HirePurchaseScreen() {
  const [contracts, setContracts] = useState<HirePurchaseContract[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [installments, setInstallments] = useState<Record<string, Installment[]>>({});
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try { setContracts(await listHirePurchase()); }
    catch (e) { setError(e instanceof Error ? e.message : 'Could not load hire-purchase contracts'); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  async function toggle(contractId: string) {
    if (open === contractId) { setOpen(null); return; }
    setOpen(contractId);
    if (!installments[contractId]) try { const rows = await listHirePurchasePayments(contractId); setInstallments((old) => ({ ...old, [contractId]: rows })); }
    catch (e) { Alert.alert('Installments unavailable', e instanceof Error ? e.message : 'Could not load schedule'); }
  }

  return <ScrollView style={styles.container} contentContainerStyle={styles.content}>
    <Text style={styles.title}>Hire Purchase</Text>
    <Text style={styles.subtitle}>Contracts are priced in GHS and scheduled into monthly installments.</Text>
    {error ? <Text style={styles.error}>{error}</Text> : null}
    <Text style={styles.card}>New contracts and payments are made in the office pages, which work out the interest. Here you can look them up.</Text>
    <Text style={styles.cardTitle}>Contracts ({contracts.length})</Text>
    {contracts.map((row) => {
      const countdown = contractCountdown(row.end_date, row.status);
      return <View key={row.contract_id} style={styles.card}>
        <Pressable onPress={() => void toggle(row.contract_id)}>
          <Text style={styles.cardTitle}>{row.product_name} · Qty {row.quantity}</Text>
          <Text style={styles.body}>{row.description ?? 'No product description'} · {row.full_name}{row.staff_number ? ` (#${row.staff_number})` : ''}</Text>
          <Text style={styles.body}>Retail {formatPeso(Number(row.retail_price))} each · term {row.duration_months} months · installment {formatPeso(Number(row.installment_amount))}</Text>
          <Text style={styles.body}>Deposit {formatPeso(Number(row.deposit))} · remaining {formatPeso(Number(row.remaining_balance))}</Text>
          <Text style={[styles.countdown, countdown.overdue && styles.error]}>{countdown.label} · {row.display_status}</Text>
          <Text style={styles.link}>{open === row.contract_id ? 'Hide payment schedule' : 'View payment schedule'}</Text>
        </Pressable>
        {open === row.contract_id ? (installments[row.contract_id] ?? []).map((p) => <Text key={p.hp_payment_id} style={styles.installment}>{p.due_date} · {formatPeso(Number(p.amount))} · {p.status}</Text>) : null}
      </View>;
    })}
    {!contracts.length ? <Text style={styles.body}>No hire-purchase contracts recorded.</Text> : null}
  </ScrollView>;
}

const styles = StyleSheet.create({ container: { flex: 1, backgroundColor: '#f7f7f7' }, content: { padding: 16, gap: 12 }, title: { fontSize: 22, fontWeight: '700' }, subtitle: { color: '#555' }, card: { backgroundColor: '#fff', borderRadius: 12, padding: 14, gap: 9 }, cardTitle: { fontSize: 16, fontWeight: '600' }, body: { color: '#444' }, countdown: { color: '#238636', fontWeight: '700' }, error: { color: '#c0392b' }, link: { color: '#1f6feb', marginTop: 4 }, installment: { borderTopWidth: 1, borderColor: '#eee', paddingTop: 8 } });
