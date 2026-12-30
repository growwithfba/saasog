import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/utils/supabaseServer'
import { createClient as createSupabaseClient } from '@supabase/supabase-js'
import { checkCap, subscriptionLockedResponse } from '@/lib/subscription'
import { calculateMarketScore } from '@/utils/scoring'

export async function POST(request: NextRequest) {
  try {
    const data = await request.json()
    const { userId, title, score, status, productData, keepaResults, marketScore, productName, originalCsvData } = data

    console.log('API: Processing submission for user ID:', userId);
    console.log('API: Submission data summary:', { 
      title, 
      productName, 
      score, 
      status, 
      hasProductData: !!productData,
      hasKeepaResults: !!keepaResults && keepaResults.length > 0,
      hasOriginalCsvData: !!originalCsvData
    });

    // Server-side validation: Check if data exceeds reasonable limits (5 CSV files worth)
    if (productData?.competitors && productData.competitors.length > 1000) {
      console.error('API: Too many competitors - possible file limit violation');
      return NextResponse.json({ 
        success: false, 
        error: 'Too many competitors in submission. Maximum 5 CSV files allowed.' 
      }, { status: 422 });
    }

    // Get the authorization token from headers
    const authHeader = request.headers.get('authorization');
    const token = authHeader?.replace('Bearer ', '');
    
    // Create authenticated Supabase client if token exists
    let dbClient;
    if (token) {
      console.log('Using authenticated client with JWT token');
      dbClient = createSupabaseClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
        {
          global: {
            headers: {
              Authorization: `Bearer ${token}`
            }
          }
        }
      );
    } else {
      console.log('No token found, using server client with cookies');
      dbClient = createClient();
    }
    
    // Use the provided userId directly
    let actualUserId = userId;
    console.log('Using provided user ID:', actualUserId);
    
    // Log Supabase connection check
    const connectionCheck = await dbClient.from('submissions').select('count');
    console.log('API: Supabase connection check:', { 
      success: !connectionCheck.error,
      error: connectionCheck.error
    });

    console.log('API: Attempting to save to Supabase with user ID:', actualUserId);
    
    // Check for recent duplicate submissions to prevent double-saves
    // Look for submissions with same user, title, and similar timestamp (within 30 seconds)
    const recentTimeThreshold = new Date(Date.now() - 30000).toISOString(); // 30 seconds ago
    const { data: recentSubmissions, error: checkError } = await dbClient
      .from('submissions')
      .select('id, title, product_name, created_at')
      .eq('user_id', actualUserId)
      .gte('created_at', recentTimeThreshold)
      .order('created_at', { ascending: false });
    
    if (!checkError && recentSubmissions && recentSubmissions.length > 0) {
      const submissionTitle = title || productName || 'Untitled Analysis';
      const duplicateSubmission = recentSubmissions.find(sub =>
        (sub.title === submissionTitle || sub.product_name === submissionTitle)
      );

      if (duplicateSubmission) {
        console.log('API: Duplicate submission detected, returning existing submission:', duplicateSubmission.id);
        return NextResponse.json({
          success: true,
          id: duplicateSubmission.id,
          message: 'Duplicate submission prevented - returning existing submission',
          duplicate: true
        }, { status: 200 });
      }
    }

    // Phase 5.4-M: vetting cap check. Must run AFTER duplicate detection
    // (so a double-click doesn't count against the cap) and BEFORE the
    // submission insert. Pro / active trial bypasses; Core hits a hard
    // 402 when used >= limit. The 402 payload includes the cap state so
    // the client can render the upgrade modal without a second call.
    const cap = await checkCap(dbClient, actualUserId, 'vetting');
    if (cap.state.isLocked) return subscriptionLockedResponse();
    if (!cap.allowed) {
      console.log('API: vetting cap reached for user', {
        userId: actualUserId,
        used: cap.used,
        limit: cap.limit,
        tier: cap.state.effectiveTier,
      });
      return NextResponse.json(
        {
          success: false,
          error: `You've used all ${cap.limit} vettings on the Core plan this period. Upgrade to Pro for unlimited vettings.`,
          cap: {
            action: 'vetting',
            used: cap.used,
            limit: cap.limit,
            remaining: cap.remaining,
            tier: cap.state.tier,
            effectiveTier: cap.state.effectiveTier,
          },
        },
        { status: 402 },
      );
    }

    // Prepare submission data
    const submissionPayload = {
      user_id: actualUserId,
      title: title || productName || 'Untitled Analysis',
      product_name: productName || title || 'Untitled Product',
      score: score,
      status: status,
      submission_data: {
        productData,
        keepaResults: keepaResults || [],
        marketScore,
        createdAt: new Date().toISOString()
      },
      original_csv_data: originalCsvData, // Store original CSV data
      metrics: {
        totalCompetitors: productData?.competitors?.length || 0,
        totalMarketCap: productData?.competitors?.reduce((sum: number, comp: any) => sum + (comp.monthlyRevenue || 0), 0) || 0,
        revenuePerCompetitor: productData?.competitors?.length > 0 
          ? (productData.competitors.reduce((sum: number, comp: any) => sum + (comp.monthlyRevenue || 0), 0) / productData.competitors.length)
          : 0
      }
    };
    
    console.log('API: Supabase insert data structure:', {
      user_id: submissionPayload.user_id,
      title: submissionPayload.title,
      product_name: submissionPayload.product_name,
      competitors_count: submissionPayload.metrics.totalCompetitors
    });
    
    // Try to insert into Supabase using server client
    // Use the server client which has proper cookie access
    const { data: supabaseData, error } = await dbClient
      .from('submissions')
      .insert(submissionPayload)
      .select()

    if (error) {
      console.error('Supabase error saving submission:', error)
      console.error('Supabase error details:', JSON.stringify(error))
      
      // Return the error instead of falling back to cookies
      // This way we can debug what's wrong with the Supabase insert
      return NextResponse.json({
        success: false,
        error: 'Failed to save to database: ' + error.message,
        details: error
      }, { status: 500 })
    }

    const savedSubmission = supabaseData[0]
    console.log('Successfully saved submission to Supabase:', savedSubmission.id)

    return NextResponse.json({ 
      success: true, 
      id: savedSubmission.id,
      message: 'Submission saved successfully to database'
    }, { status: 201 })
  } catch (error) {
    console.error('Error saving submission:', error)
    return NextResponse.json(
      { success: false, error: 'Failed to save submission: ' + error.message },
      { status: 500 }
    )
  }
}

export async function GET(request: NextRequest) {
  try {
    const url = new URL(request.url)
    const userId = url.searchParams.get('userId')
    // Optional narrowing params. /vetting/[asin] passes one of these so the
    // server returns a single submission instead of the user's entire
    // history — payload + scoring-fallback work scales O(N) without them,
    // which is the main reason the vetting page load grew from ~20s to
    // ~2min as accounts accumulated submissions.
    const filterAsin = url.searchParams.get('asin')?.trim().toUpperCase() || null
    const filterSubmissionId = url.searchParams.get('submissionId')?.trim() || null

    if (!userId) {
      return NextResponse.json(
        { success: false, error: 'User ID is required' },
        { status: 400 }
      )
    }

    console.log('API GET: Fetching submissions for user:', userId);

    // Get the authorization token from headers
    const authHeader = request.headers.get('authorization');
    const token = authHeader?.replace('Bearer ', '');

    // Create authenticated Supabase client if token exists
    let serverSupabase;
    if (token) {
      console.log('GET: Using authenticated client with JWT token');
      serverSupabase = createSupabaseClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
        {
          global: {
            headers: {
              Authorization: `Bearer ${token}`
            }
          }
        }
      );
    } else {
      console.log('GET: No token found, using server client with cookies');
      serverSupabase = createClient();
    }

    // Try to get submissions from Supabase
    try {
      let query = serverSupabase
        .from('submissions')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false });

      if (filterSubmissionId) {
        query = query.eq('id', filterSubmissionId);
      } else if (filterAsin) {
        // Resolve the research_product first so we can filter by the FK on
        // the submissions table — that's the path BloomLens-origin
        // submissions take. If no research_product exists for this ASIN
        // (legacy CSV-upload case), fall back to a JSONB match on the
        // primary ASIN stored inside submission_data.productData.
        const { data: rp } = await serverSupabase
          .from('research_products')
          .select('id')
          .eq('user_id', userId)
          .eq('asin', filterAsin)
          .maybeSingle();

        if (rp?.id) {
          query = query.eq('research_products_id', rp.id);
        } else {
          query = query.eq('submission_data->productData->>asin', filterAsin);
        }
      }

      const { data: submissions, error } = await query;

      if (error) {
        console.error('Supabase error fetching submissions:', error);
        throw error;
      }

      if (submissions && submissions.length > 0) {
        // Transform Supabase data to match the expected format
        const transformedSubmissions = submissions.map(sub => {
          const lensExpansions = Array.isArray(sub.submission_data?.lensExpansions)
            ? sub.submission_data.lensExpansions
            : [];

          // Transitional fallback: BloomLens-origin submissions created before
          // the auto-score-on-create fix landed have score: null + status: null
          // even though they have competitors. Compute on-the-fly so the
          // /vetting list shows a meaningful pill instead of "0% / N/A".
          // Once the auto-score fix is in production for ~7 days this fallback
          // can be retired.
          let derivedScore: number | null = sub.score;
          let derivedStatus: string | null = sub.status;
          if (
            (sub.score == null || sub.status == null) &&
            sub.submission_data?.__lens_origin === true
          ) {
            const competitors = sub.submission_data?.productData?.competitors || [];
            if (competitors.length > 0) {
              const computed = calculateMarketScore(
                competitors,
                sub.submission_data?.keepaResults || []
              );
              derivedScore = computed.score;
              derivedStatus = computed.status;
            }
          }

          return {
            id: sub.id,
            userId: sub.user_id,
            title: sub.title,
            score: derivedScore,
            status: derivedStatus,
            productName: sub.product_name,
            createdAt: sub.created_at,
            productData: sub.submission_data?.productData || {},
            keepaResults: sub.submission_data?.keepaResults || [],
            marketScore: sub.submission_data?.marketScore || {},
            metrics: sub.metrics || {},
            research_product_id: sub.research_products_id || null,
            is_public: Boolean(sub.is_public),
            public_shared_at: sub.public_shared_at || null,
            aiSummary: sub.ai_summary || null,
            adjustment: sub.submission_data?.adjustment || null,
            originalSnapshot: sub.submission_data?.originalSnapshot || null,
            // Phase 5.4-O — surface the Lens-expansion log so /vetting/[asin]
            // can render the recalc banner + per-batch undo, and the
            // /vetting list page can show the "+N new" badge.
            lensExpansions,
            hasUnacknowledgedExpansion: lensExpansions.some((e: any) => !e?.acknowledged),
            // Transitional: the legacy __lens_pending_recalc flag (set by
            // pre-5.4-O analyze-market) so the banner can fall back when
            // BloomLens hit the production-version of analyze-market and
            // wrote the legacy flag without a lensExpansions[] entry.
            // Drop after PR A ships to production for a full deploy cycle.
            lensPendingRecalcLegacy: Boolean(sub.submission_data?.__lens_pending_recalc),
          };
        })
        
        console.log(`Retrieved ${transformedSubmissions.length} submissions from Supabase`);
        return NextResponse.json({
          success: true,
          submissions: transformedSubmissions,
          source: 'supabase'
        });
      } else {
        console.log('No submissions found in Supabase for user:', userId);
        return NextResponse.json({
          success: true,
          submissions: [],
          source: 'supabase'
        });
      }
    } catch (supabaseError) {
      console.error('Supabase error:', supabaseError)
      
      return NextResponse.json({
        success: false,
        error: 'Database error: ' + supabaseError.message
      }, { status: 500 });
    }
  } catch (error) {
    console.error('Error fetching submissions:', error)
    return NextResponse.json(
      { success: false, error: 'Failed to fetch submissions' },
      { status: 500 }
    )
  }
}
