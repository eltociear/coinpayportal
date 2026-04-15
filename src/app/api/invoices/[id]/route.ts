import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { authenticateRequest, isMerchantAuth, isBusinessAuth } from '@/lib/auth/middleware';

type InvoiceOwnerFilter =
  | { field: 'user_id'; value: string }
  | { field: 'business_id'; value: string };

async function resolveAuth(request: NextRequest): Promise<
  { ok: true; filter: InvoiceOwnerFilter } | { ok: false; status: number; error: string }
> {
  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
  const authResult = await authenticateRequest(supabase, request.headers.get('authorization'));
  if (!authResult.success || !authResult.context) {
    return { ok: false, status: 401, error: authResult.error || 'Unauthorized' };
  }
  if (isMerchantAuth(authResult.context)) {
    return { ok: true, filter: { field: 'user_id', value: authResult.context.merchantId } };
  }
  if (isBusinessAuth(authResult.context)) {
    return { ok: true, filter: { field: 'business_id', value: authResult.context.businessId } };
  }
  return { ok: false, status: 401, error: 'Unauthorized' };
}

/**
 * GET /api/invoices/[id]
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const auth = await resolveAuth(request);
    if (!auth.ok) return NextResponse.json({ success: false, error: auth.error }, { status: auth.status });

    const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
    const { data: invoice, error } = await supabase
      .from('invoices')
      .select(`
        *,
        clients (id, name, email, company_name, phone, address),
        businesses (id, name, description),
        invoice_schedules (*)
      `)
      .eq('id', id)
      .eq(auth.filter.field, auth.filter.value)
      .single();

    if (error || !invoice) {
      return NextResponse.json({ success: false, error: 'Invoice not found' }, { status: 404 });
    }

    return NextResponse.json({ success: true, invoice });
  } catch (error) {
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * PUT /api/invoices/[id]
 */
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const auth = await resolveAuth(request);
    if (!auth.ok) return NextResponse.json({ success: false, error: auth.error }, { status: auth.status });

    const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
    const body = await request.json();

    const { data: existing } = await supabase
      .from('invoices')
      .select('status')
      .eq('id', id)
      .eq(auth.filter.field, auth.filter.value)
      .single();

    if (!existing) {
      return NextResponse.json({ success: false, error: 'Invoice not found' }, { status: 404 });
    }

    const allowedFields: Record<string, unknown> = {};
    const editableFields = ['client_id', 'currency', 'amount', 'crypto_currency', 'due_date', 'notes', 'merchant_wallet_address', 'wallet_id'];

    if (existing.status === 'draft') {
      for (const field of editableFields) {
        if (body[field] !== undefined) allowedFields[field] = body[field];
      }
    }

    if (body.status) {
      const transitions: Record<string, string[]> = {
        draft: ['sent', 'cancelled'],
        sent: ['paid', 'overdue', 'cancelled'],
        overdue: ['paid', 'cancelled'],
      };
      const allowed = transitions[existing.status] || [];
      if (allowed.includes(body.status)) {
        allowedFields.status = body.status;
        if (body.status === 'paid') {
          allowedFields.paid_at = new Date().toISOString();
          if (body.tx_hash) allowedFields.tx_hash = body.tx_hash;
        }
      } else {
        return NextResponse.json(
          { success: false, error: `Cannot transition from ${existing.status} to ${body.status}` },
          { status: 400 }
        );
      }
    }

    allowedFields.updated_at = new Date().toISOString();

    const { data: invoice, error } = await supabase
      .from('invoices')
      .update(allowedFields)
      .eq('id', id)
      .eq(auth.filter.field, auth.filter.value)
      .select(`*, clients (id, name, email, company_name), businesses (id, name)`)
      .single();

    if (error || !invoice) {
      return NextResponse.json({ success: false, error: 'Update failed' }, { status: 400 });
    }

    return NextResponse.json({ success: true, invoice });
  } catch (error) {
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * DELETE /api/invoices/[id]
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const auth = await resolveAuth(request);
    if (!auth.ok) return NextResponse.json({ success: false, error: auth.error }, { status: auth.status });

    const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);

    const { data: invoice } = await supabase
      .from('invoices')
      .select('status')
      .eq('id', id)
      .eq(auth.filter.field, auth.filter.value)
      .single();

    if (!invoice) {
      return NextResponse.json({ success: false, error: 'Invoice not found' }, { status: 404 });
    }

    if (invoice.status !== 'draft') {
      return NextResponse.json({ success: false, error: 'Only draft invoices can be deleted' }, { status: 400 });
    }

    const { error } = await supabase
      .from('invoices')
      .delete()
      .eq('id', id)
      .eq(auth.filter.field, auth.filter.value);

    if (error) {
      return NextResponse.json({ success: false, error: 'Failed to delete invoice' }, { status: 500 });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}
