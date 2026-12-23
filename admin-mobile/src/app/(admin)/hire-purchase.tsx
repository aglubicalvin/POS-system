import { useCallback, useEffect, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { listContractPayments, paymentLine, reversePayment, type ContractPayment } from '@/lib/hire-purchase-payments';
import { newRequestId } from '@/lib/request-id';
import { formatPeso } from '@/lib/summary';
import { contractCountdown, installmentLine, listHirePurchase, listHirePurchasePayments, type HirePurchaseContract, type Installment } from '@/lib/phase43';

/** The payment being reversed. The request keeps its ID while it is retried, so it acts once. */
interface Reversal { payment: ContractPayment; requestId: string; reason: string; sending: boolean }

export default function HirePurchaseScreen() {
  const [contracts, setContracts] = useState<HirePurchaseContract[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [installments, setInstallments] = useState<Record<string, Installment[]>>({});
  const [payments, setPayments] = useState<Record<string, ContractPayment[]>>({});
  const [reversal, setReversal] = useState<Reversal | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try { setContracts(await listHirePurchase()); }
    catch (e) { setError(e instanceof Error ? e.message : 'Could not load hire-purchase contracts'); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  async function show(contractId: string) {
    try {
      const [rows, paid] = await Promise.all([listHirePurchasePayments(contractId), listContractPayments(contractId)]);
      setInstallments((old) => ({ ...old, [contractId]: rows }));
      setPayments((old) => ({ ...old, [contractId]: paid }));
    } catch (e) { Alert.alert('Installments unavailable', e instanceof Error ? e.message : 'Could not load schedule'); }
  }
  async function toggle(contractId: string) {
    setReversal(null);
    if (open === contractId) { setOpen(null); return; }
    setOpen(contractId);
    await show(contractId);
  }
  async function reverse(contractId: string, asked: Reversal) {
    setReversal({ ...asked, sending: true });
    try {
      await reversePayment({ requestId: asked.requestId, paymentId: asked.payment.payment_id, reason: asked.reason });
      setReversal(null);
    } catch (e) {
      setReversal({ ...asked, sending: false });
      Alert.alert('Payment not reversed', e instanceof Error ? e.message : 'Try again');
    }
    await Promise.all([load(), show(contractId)]);
  }

  return <ScrollView style={styles.container} contentContainerStyle={styles.content}>
    <Text style={styles.title}>Hire Purchase</Text>
    <Text style={styles.subtitle}>Contracts are priced in GHS and scheduled into monthly installments.</Text>
    {error ? <Text style={styles.error}>{error}</Text> : null}
    <Text style={styles.card}>New contracts and payments are made in the office pages, which work out the interest. Here you can look them up, and reverse a payment that was typed in wrongly.</Text>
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
        {open === row.contract_id ? <>
          {(installments[row.contract_id] ?? []).map((p) => <Text key={p.hp_payment_id} style={styles.installment}>{installmentLine(p)}</Text>)}
          <Text style={styles.cardTitle}>Payments ({(payments[row.contract_id] ?? []).length})</Text>
          {(payments[row.contract_id] ?? []).map((p) => <View key={p.payment_id} style={styles.installment}>
            <Text style={p.reversed === null ? undefined : styles.reversed}>{paymentLine(p)}</Text>
            {p.reversed !== null || p.fromSalary || row.status === 'cancelled' ? null : reversal?.payment.payment_id !== p.payment_id
              ? <Pressable accessibilityRole="button" onPress={() => setReversal({ payment: p, requestId: newRequestId(), reason: '', sending: false })}><Text style={styles.link}>Reverse this payment</Text></Pressable>
              : <View style={styles.form}>
                <Text style={styles.body}>For money that never came or was typed in wrongly. The payment stays in the list but no longer counts, and what it had paid is owed again. This can’t be undone.</Text>
                <TextInput style={styles.input} placeholder="Why is it reversed?" accessibilityLabel="Why is it reversed?" value={reversal.reason} onChangeText={(reason) => setReversal({ ...reversal, reason })} editable={!reversal.sending} />
                <Pressable accessibilityRole="button" style={styles.button} disabled={reversal.sending} onPress={() => void reverse(row.contract_id, reversal)}><Text style={styles.buttonText}>{reversal.sending ? 'Reversing…' : `Reverse ${formatPeso(p.amount)}`}</Text></Pressable>
                <Pressable accessibilityRole="button" disabled={reversal.sending} onPress={() => setReversal(null)}><Text style={styles.link}>Keep it</Text></Pressable>
              </View>}
          </View>)}
        </> : null}
      </View>;
    })}
    {!contracts.length ? <Text style={styles.body}>No hire-purchase contracts recorded.</Text> : null}
  </ScrollView>;
}

const styles = StyleSheet.create({ container: { flex: 1, backgroundColor: '#f7f7f7' }, content: { padding: 16, gap: 12 }, title: { fontSize: 22, fontWeight: '700' }, subtitle: { color: '#555' }, card: { backgroundColor: '#fff', borderRadius: 12, padding: 14, gap: 9 }, cardTitle: { fontSize: 16, fontWeight: '600' }, body: { color: '#444' }, countdown: { color: '#238636', fontWeight: '700' }, error: { color: '#c0392b' }, link: { color: '#1f6feb', marginTop: 4 }, installment: { borderTopWidth: 1, borderColor: '#eee', paddingTop: 8 }, reversed: { color: '#777' }, form: { gap: 8, paddingTop: 8 }, input: { borderWidth: 1, borderColor: '#ccc', borderRadius: 8, padding: 10 }, button: { backgroundColor: '#c0392b', borderRadius: 8, padding: 12, alignItems: 'center' }, buttonText: { color: '#fff', fontWeight: '600' } });
