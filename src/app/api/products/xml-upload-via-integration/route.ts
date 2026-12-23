import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth/options";
import crypto from 'crypto';
import { createSupabaseAdminClient } from "@/lib/supabase/server";
import { parseGoogleFeed } from '@/workers/ts-util-worker/src/google-feed';

function normalizeIdentityValue(value: unknown): string {
  return String(value ?? '').trim().toLowerCase();
}

function getImportIdentityKey(row: { ean?: unknown; sku?: unknown; brand?: unknown }): string | null {
  const ean = normalizeIdentityValue(row.ean);
  if (ean) {
    return `ean:${ean}`;
  }

  const sku = normalizeIdentityValue(row.sku);
  const brand = normalizeIdentityValue(row.brand);
  if (sku && brand) {
    return `sku-brand:${sku}:${brand}`;
  }

  return null;
}

export async function POST(req: NextRequest) {
  try {
    // Check authentication
    const session = await getServerSession(authOptions);
    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Ensure the user ID is in UUID format for consistent handling
    const ensureUUID = (id: string): string => {
      // Check if the ID is already a valid UUID
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (uuidRegex.test(id)) {
        return id;
      }

      // If not a UUID, create a deterministic UUID v5 from the ID
      return crypto.createHash('md5').update(id).digest('hex').replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5');
    };

    const userId = ensureUUID(session.user.id);

    // Parse the form data
    const formData = await req.formData();
    const integrationId = formData.get('integrationId') as string;
    const file = formData.get('file') as File;

    // Validate required fields
    if (!integrationId || !file) {
      return NextResponse.json(
        { error: "Missing required fields: integrationId, file" },
        { status: 400 }
      );
    }

    // Use the admin client to bypass RLS
    const supabase = createSupabaseAdminClient();

    // Verify the integration exists and belongs to the user
    const { data: integration, error: integrationError } = await supabase
      .from('integrations')
      .select('id, name')
      .eq('id', integrationId)
      .eq('user_id', userId)
      .single();

    if (integrationError || !integration) {
      return NextResponse.json(
        { error: "Integration not found or access denied" },
        { status: 404 }
      );
    }

    // Read and parse the XML file
    const fileContent = await file.text();

    const settings = await supabase.from('user_settings').select('primary_currency')
      .eq('user_id', userId).maybeSingle();
    if (settings.error) {
      return NextResponse.json({ error: 'Cannot verify feed currency' }, { status: 500 });
    }
    let items;
    try {
      items = parseGoogleFeed(fileContent, settings.data?.primary_currency);
    } catch (error) {
      return NextResponse.json(
        { error: `XML parsing error: ${error instanceof Error ? error.message : 'Invalid XML format'}` },
        { status: 400 }
      );
    }

    // Create an integration run to track this XML upload
    const { data: integrationRun, error: runError } = await supabase
      .from('integration_runs')
      .insert({
        integration_id: integrationId,
        user_id: userId,
        status: 'pending',
        products_processed: 0,
        products_updated: 0,
        products_created: 0,
        log_details: JSON.stringify([{
          timestamp: new Date().toISOString(),
          level: 'info',
          phase: 'XML_UPLOAD',
          message: `XML upload initiated: ${file.name}`
        }])
      })
      .select()
      .single();

    if (runError) {
      console.error('Error creating integration run:', runError);
      return NextResponse.json(
        { error: 'Failed to create integration run' },
        { status: 500 }
      );
    }

    // Process each item in the XML and insert into temp_integrations_scraped_data
    const now = new Date().toISOString();
    let recordsInserted = 0;
    let duplicatesSkipped = 0;
    const seenProductKeys = new Set<string>();

    for (const product of items) {
      const identityKey = getImportIdentityKey(product);
      if (identityKey && seenProductKeys.has(identityKey)) {
        duplicatesSkipped++;
        continue;
      }
      if (identityKey) {
        seenProductKeys.add(identityKey);
      }

      // Insert into temp_integrations_scraped_data
      const { error: insertError } = await supabase
        .from('temp_integrations_scraped_data')
        .insert({
          integration_run_id: integrationRun.id,
          integration_id: integrationId,
          user_id: userId,
          ...product,
          status: 'conflict_check', // Use special status to prevent automatic processing
          created_at: now
        });

      if (insertError) {
        console.error(`Failed to insert XML item: ${insertError.message}`);
        continue; // Skip to next item
      }

      recordsInserted++;
    }

    // Get all the inserted record IDs for conflict detection
    const { error: recordsError } = await supabase
      .from('temp_integrations_scraped_data')
      .select('id')
      .eq('integration_run_id', integrationRun.id)
      .eq('status', 'conflict_check');

    if (recordsError) {
      console.error('Error fetching inserted records:', recordsError);
      return NextResponse.json(
        { error: 'Failed to fetch inserted records for conflict detection' },
        { status: 500 }
      );
    }

    // Records will be processed automatically by the database trigger

    // Process the staged data using the database function
    const { data: processResult, error: processError } = await supabase
      .rpc('process_all_pending_temp_integrations', { p_user_id: userId });

    if (processError) {
      console.error('Error processing integration products:', processError);
      return NextResponse.json(
        { error: 'Failed to process uploaded products' },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      productsAdded: processResult?.products_created || 0,
      pricesUpdated: processResult?.products_updated || 0,
      duplicatesSkipped,
      message: `Successfully processed XML file. Inserted ${recordsInserted} records into staging.`
    });

  } catch (error) {
    console.error("Error processing XML upload via integration:", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Unknown error" },
      { status: 500 }
    );
  }
}
