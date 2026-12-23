import { report } from '../products/report';

export async function GET() {
  return report(async (db, user) => {
    const { data, error } = await db.rpc('insights_margin_inputs', { p_user_id: user });
    if (error) throw error;
    if (!Array.isArray(data?.products) || !Number.isInteger(data.total) || !/^[A-Z]{3}$/.test(data.currency)) {
      throw new Error('Invalid margin report');
    }
    return data;
  });
}
