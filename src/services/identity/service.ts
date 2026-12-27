import { config } from '../../shared/config.js';
import { type Role, signToken } from '../../shared/auth.js';
import { type Db, pool, transaction } from '../../shared/db.js';
import { conflict, unauthorized } from '../../shared/errors.js';
import { type Point, randomNear } from '../../shared/geo.js';
import { checkPassword, hashPassword } from './passwords.js';

const DEFAULT_CENTRE: Point = { lat: 12.9716, lng: 77.5946 }; // Bengaluru
const DEFAULT_MENU = [
  ['Margherita Pizza', 249],
  ['Paneer Tikka Roll', 149],
  ['Veg Biryani', 199],
] as const;

export interface Registration {
  role: Exclude<Role, 'admin'>;
  name: string;
  email: string;
  password: string;
  location?: Point;
  capacity: number;
  prep_minutes: number;
  menu: { name: string; price: number }[];
}

export async function register(input: Registration) {
  const passwordHash = await hashPassword(input.password);
  const id = await transaction(async (tx) => {
    const user = await tx.query<{ id: string }>(
      `INSERT INTO users (role, name, email, password_hash, home_lat, home_lng)
       VALUES ($1, $2, lower($3), $4, $5, $6)
       ON CONFLICT (email) DO NOTHING RETURNING id`,
      [
        input.role, input.name, input.email, passwordHash,
        input.role === 'customer' ? input.location?.lat : null,
        input.role === 'customer' ? input.location?.lng : null,
      ],
    );
    const userId = user.rows[0]?.id;
    if (!userId) throw conflict('EMAIL_TAKEN', 'An account with this email already exists');

    if (input.role === 'rider') {
      await tx.query('INSERT INTO riders (id, capacity) VALUES ($1, $2)', [userId, input.capacity]);
    }
    if (input.role === 'restaurant') {
      const location = input.location as Point; // the route schema requires it
      await tx.query(
        'INSERT INTO restaurants (id, lat, lng, prep_minutes) VALUES ($1, $2, $3, $4)',
        [userId, location.lat, location.lng, input.prep_minutes],
      );
      for (const item of input.menu) {
        await tx.query(
          'INSERT INTO menu_items (restaurant_id, name, price) VALUES ($1, $2, $3)',
          [userId, item.name, item.price],
        );
      }
    }
    return userId;
  });
  return { id, role: input.role, token: await signToken({ id, role: input.role }) };
}

export async function login(email: string, password: string) {
  const { rows } = await pool.query<{ id: string; role: Role; password_hash: string | null }>(
    'SELECT id, role, password_hash FROM users WHERE email = lower($1)',
    [email],
  );
  const user = rows[0];
  // The same answer for "no such email" and "wrong password", so emails cannot be probed.
  if (!user?.password_hash || !(await checkPassword(password, user.password_hash))) {
    throw unauthorized('Wrong email or password');
  }
  return { id: user.id, role: user.role, token: await signToken(user) };
}

/** Admins cannot register. The one admin comes from the environment. */
export async function seedAdmin(): Promise<void> {
  if (!config.ADMIN_EMAIL || !config.ADMIN_PASSWORD) return;
  await pool.query(
    `INSERT INTO users (role, name, email, password_hash) VALUES ('admin', 'Admin', lower($1), $2)
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash
     WHERE users.role = 'admin'`,
    [config.ADMIN_EMAIL, await hashPassword(config.ADMIN_PASSWORD)],
  );
}

export const DEMO_PASSWORD = 'tomato-demo';

/** Four ready-made logins for reviewers, one per role. Only created with EVAL_MODE on. */
export async function seedDemoAccounts(): Promise<void> {
  const passwordHash = await hashPassword(DEMO_PASSWORD);
  const { lat, lng } = DEFAULT_CENTRE;
  await transaction(async (tx) => {
    const id = async (role: Role) => {
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO users (role, name, email, password_hash, home_lat, home_lng)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash RETURNING id`,
        [role, `Demo ${role}`, `${role}@demo.tomato.dev`, passwordHash, lat + 0.015, lng + 0.01],
      );
      return rows[0]!.id;
    };
    await id('customer');
    await id('admin');
    await tx.query('INSERT INTO riders (id) VALUES ($1) ON CONFLICT DO NOTHING', [await id('rider')]);

    const restaurantId = await id('restaurant');
    const added = await tx.query(
      `INSERT INTO restaurants (id, lat, lng, allow_custom_items) VALUES ($1, $2, $3, true)
       ON CONFLICT DO NOTHING`,
      [restaurantId, lat, lng],
    );
    if (added.rowCount) {
      for (const [name, price] of DEFAULT_MENU) {
        await tx.query('INSERT INTO menu_items (restaurant_id, name, price) VALUES ($1, $2, $3)',
          [restaurantId, name, price]);
      }
    }
  });
}

export interface EvalRequest {
  riders: number;
  restaurants: number;
  customers: number;
  near?: Point;
  rider_capacity: number;
  restaurant_locations?: Point[];
}

/** Test hook: creates many actors at once and returns a token for each. */
export async function createEvalActors(input: EvalRequest) {
  const near = input.near ?? DEFAULT_CENTRE;

  return transaction(async (tx) => {
    const riders = await insertUsers(tx, 'rider', input.riders);
    await tx.query(
      'INSERT INTO riders (id, capacity) SELECT id, $2 FROM unnest($1::uuid[]) AS id',
      [riders, input.rider_capacity],
    );

    const restaurants = await insertUsers(tx, 'restaurant', input.restaurants);
    const places = restaurants.map((_, i) => input.restaurant_locations?.[i] ?? randomNear(near, 1));
    await tx.query(
      `INSERT INTO restaurants (id, lat, lng, allow_custom_items)
       SELECT id, lat, lng, true
         FROM unnest($1::uuid[], $2::float8[], $3::float8[]) AS place (id, lat, lng)`,
      [restaurants, places.map((p) => p.lat), places.map((p) => p.lng)],
    );
    await tx.query(
      `INSERT INTO menu_items (restaurant_id, name, price)
       SELECT id, item.name, item.price
         FROM unnest($1::uuid[]) AS id,
              unnest($2::text[], $3::numeric[]) AS item (name, price)`,
      [restaurants, DEFAULT_MENU.map(([name]) => name), DEFAULT_MENU.map(([, price]) => price)],
    );

    const homes = Array.from({ length: input.customers }, () => randomNear(near, 3));
    const customers = await insertUsers(tx, 'customer', input.customers, homes);

    return {
      riders: await Promise.all(
        riders.map(async (id) => ({
          id, token: await signToken({ id, role: 'rider' }), capacity: input.rider_capacity,
        })),
      ),
      restaurants: await withTokens(restaurants, 'restaurant'),
      customers: await withTokens(customers, 'customer'),
    };
  });
}

async function insertUsers(tx: Db, role: Role, count: number, homes: Point[] = []): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO users (role, name, home_lat, home_lng)
     SELECT $1, 'eval-' || $1 || '-' || n, ($3::float8[])[n], ($4::float8[])[n]
       FROM generate_series(1, $2::int) AS n
     RETURNING id`,
    [role, count, homes.map((p) => p.lat), homes.map((p) => p.lng)],
  );
  return rows.map((row) => row.id);
}

const withTokens = (ids: string[], role: Role) =>
  Promise.all(ids.map(async (id) => ({ id, token: await signToken({ id, role }) })));
