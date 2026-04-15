import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { authenticateRequest, isMerchantAuth, isBusinessAuth } from '@/lib/auth/middleware';
import { getFeePercentage } from '@/lib/payments/fees';
import { isBusinessPaidTier } from '@/lib/entitlements/service';

/**
 * GET /api/invoices
 * List all invoices for authenticated merchant or business (API key)
 */
export async function GET(request: NextRequest) {
  try {
    const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
    const authHeader = request.headers.get('authorization');
    const authResult = await authenticateRequest(supabase, authHeader);

    if (!authResult.success || !authResult.context) {
      return NextResponse.json({ success: false, error: authResult.error || 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const businessId = searchParams.get('business_id');
    const status = searchParams.get('status');
    const clientId = searchParams.get('client_id');
    const dateFrom = searchParams.get('date_from');
    const dateTo = searchParams.get('date_to');

    let query = supabase
      .from('invoices')
      .select(`
        *,
        clients (id, name, email, company_name),
        businesses (id, name)
      `)
      .order('created_at', { ascending: false });

    if (isMerchantAuth(authResult.context)) {
      query = query.eq('user_id', authResult.context.merchantId);
      if (businessId) query = query.eq('business_id', businessId);
    } else if (isBusinessAuth(authResult.context)) {
      // API key auth: scope to this business only
      query = query.eq('business_id', authResult.context.businessId);
    }

    if (status) query = query.eq('status', status);
    if (clientId) query = query.eq('client_id', clientId);
    if (dateFrom) query = query.gte('created_at', new Date(dateFrom).toISOString());
    if (dateTo) {
      const endDate = new Date(dateTo);
      endDate.setDate(endDate.getDate() + 1);
      query = query.lt('created_at', endDate.toISOString());
    }

    const { data: invoices, error } = await query;

    if (error) {
      console.error('Error fetching invoices:', error);
      return NextResponse.json({ success: false, error: 'Failed to fetch invoices' }, { status: 500 });
    }

    return NextResponse.json({ success: true, invoices: invoices || [] });
  } catch (error) {
    console.error('List invoices error:', error);
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * POST /api/invoices
 * Create a new invoice. Supports both JWT and API key authentication.
 *
 * API key auth: business_id is inferred from the key (body field optional but must match if provided).
 * JWT auth: business_id required in body.
 */
export async function POST(request: NextRequest) {
  try {
    const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
    const authHeader = request.headers.get('authorization');
    const authResult = await authenticateRequest(supabase, authHeader);

    if (!authResult.success || !authResult.context) {
      return NextResponse.json({ success: false, error: authResult.error || 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const {
      business_id: bodyBusinessId, client_id, currency, amount, crypto_currency,
      due_date, notes, wallet_id, merchant_wallet_address,
      schedule, // optional: { recurrence, custom_interval_days, end_date, max_occurrences }
    } = body;

    if (!amount || amount <= 0) {
      return NextResponse.json({ success: false, error: 'Positive amount is required' }, { status: 400 });
    }

    let resolvedBusinessId: string;
    let resolvedMerchantId: string;

    if (isBusinessAuth(authResult.context)) {
      // API key auth: business is known from the key
      resolvedBusinessId = authResult.context.businessId;
      resolvedMerchantId = authResult.context.merchantId;

      // If caller also passed business_id, it must match
      if (bodyBusinessId && bodyBusinessId !== resolvedBusinessId) {
        return NextResponse.json({ success: false, error: 'business_id does not match API key' }, { status: 403 });
      }
    } else if (isMerchantAuth(authResult.context)) {
      if (!bodyBusinessId) {
        return NextResponse.json({ success: false, error: 'business_id is required' }, { status: 400 });
      }
      resolvedMerchantId = authResult.context.merchantId;
      resolvedBusinessId = bodyBusinessId;

      // Verify business belongs to this merchant
      const { data: business } = await supabase
        .from('businesses')
        .select('id')
        .eq('id', resolvedBusinessId)
        .eq('merchant_id', resolvedMerchantId)
        .single();

      if (!business) {
        return NextResponse.json({ success: false, error: 'Business not found' }, { status: 404 });
      }
    } else {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }

    // Generate invoice number
    const { data: maxInvoice } = await supabase
      .from('invoices')
      .select('invoice_number')
      .eq('business_id', resolvedBusinessId)
      .order('created_at', { ascending: false })
      .limit(1)
      .single();

    let nextNum = 1;
    if (maxInvoice?.invoice_number) {
      const match = maxInvoice.invoice_number.match(/INV-(\d+)/);
      if (match) nextNum = parseInt(match[1], 10) + 1;
    }
    const invoiceNumber = `INV-${String(nextNum).padStart(3, '0')}`;

    // Determine fee rate
    const isPaidTier = await isBusinessPaidTier(supabase, resolvedBusinessId);
    const feeRate = getFeePercentage(isPaidTier);

    const { data: invoice, error } = await supabase
      .from('invoices')
      .insert({
        user_id: resolvedMerchantId,
        business_id: resolvedBusinessId,
        client_id: client_id || null,
        invoice_number: invoiceNumber,
        status: 'draft',
        currency: currency || 'USD',
        amount,
        crypto_currency: crypto_currency || null,
        merchant_wallet_address: merchant_wallet_address || null,
        wallet_id: wallet_id || null,
        fee_rate: feeRate,
        due_date: due_date || null,
        notes: notes || null,
      })
      .select(`
        *,
        clients (id, name, email, company_name),
        businesses (id, name)
      `)
      .single();

    if (error) {
      console.error('Create invoice error:', error);
      return NextResponse.json({ success: false, error: error.message }, { status: 400 });
    }

    // Create schedule if provided
    if (schedule && schedule.recurrence) {
      const { error: schedError } = await supabase
        .from('invoice_schedules')
        .insert({
          invoice_id: invoice.id,
          recurrence: schedule.recurrence,
          custom_interval_days: schedule.custom_interval_days || null,
          next_due_date: due_date || new Date().toISOString(),
          end_date: schedule.end_date || null,
          max_occurrences: schedule.max_occurrences || null,
        });

      if (schedError) {
        console.error('Create schedule error:', schedError);
      }
    }

    return NextResponse.json({ success: true, invoice }, { status: 201 });
  } catch (error) {
    console.error('Create invoice error:', error);
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}
