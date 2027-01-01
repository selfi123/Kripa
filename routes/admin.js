const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const pool = require('../db/pool');
const pushRouter = require('./push');
const { deriveProductStock, withDerivedStock, normalizeWeightPrices } = require('../utils/stock');

const cloudinary = require('cloudinary').v2;
cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET
});

async function uploadToCloudinary(base64Str, folder = 'kripa') {
    if (!base64Str || typeof base64Str !== 'string' || !base64Str.startsWith('data:image')) return base64Str;
    if (!process.env.CLOUDINARY_CLOUD_NAME) {
        console.warn('CLOUDINARY_CLOUD_NAME not set. Falling back to DB storage.');
        return base64Str;
    }
    try {
        const result = await cloudinary.uploader.upload(base64Str, { folder });
        return result.secure_url;
    } catch (err) {
        console.error('Cloudinary upload error:', err);
        return base64Str;
    }
}

const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '').split(',').map(e => e.trim().toLowerCase());

// ── Token store ───────────────────────────────────────────────────────────────
const validTokens = new Map();

// ── Auth middleware ───────────────────────────────────────────────────────────
function auth(req, res, next) {
    if (req.session?.isAdmin) return next();
    if (req.isAuthenticated?.() && ADMIN_EMAILS.includes((req.user?.email || '').toLowerCase())) return next();
    const token = req.headers['x-admin-token'] || req.query.token;
    if (token && (validTokens.has(token) || (req.session?.adminToken && req.session.adminToken === token))) return next();
    return res.status(401).json({ error: 'Unauthorized' });
}

// ── GET /api/admin/orders – all orders with items + address ───────────────────
router.get('/orders', auth, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT id, user_id, guest_email, items, address, subtotal, delivery_charge, total, 
              status, razorpay_order_id, razorpay_payment_id, courier_name, tracking_id, created_at
       FROM orders ORDER BY created_at DESC`
        );
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── PATCH /api/admin/orders/:id/status – update delivery status ───────────────
router.patch('/orders/:id/status', auth, express.json(), async (req, res) => {
    const allowed = ['pending', 'processing', 'shipped', 'delivered', 'cancelled', 'refunding', 'refunded'];
    const { status, tracking_id } = req.body;
    if (!allowed.includes(status)) return res.status(400).json({ error: 'Invalid status' });
    try {
        let queryStr = `UPDATE orders SET status=$1, updated_at=NOW() WHERE id=$2 RETURNING *`;
        let queryParams = [status, req.params.id];

        if (req.body.hasOwnProperty('tracking_id')) {
            if (!tracking_id) {
                // Wipe tracking ID and existing tracking data
                queryStr = `UPDATE orders SET status=$1, tracking_id=NULL, tracking_data=NULL, tracking_updated_at=NULL, updated_at=NOW() WHERE id=$2 RETURNING *`;
                queryParams = [status, req.params.id];
            } else {
                queryStr = `UPDATE orders SET status=$1, tracking_id=$2, updated_at=NOW() WHERE id=$3 RETURNING *`;
                queryParams = [status, tracking_id, req.params.id];
            }
        }

        const { rows } = await pool.query(queryStr, queryParams);
        if (!rows.length) return res.status(404).json({ error: 'Order not found' });

        // Auto-sync with ParcelsApp immediately upon admin save
        const finalTrackingId = tracking_id || rows[0].tracking_id;
        const apiKey = process.env.PARCELSAPP_API_KEY;
        if (finalTrackingId && apiKey) {
            try {
                const resp = await fetch('https://parcelsapp.com/api/v3/shipments/tracking', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        shipments: [{ trackingId: finalTrackingId, destinationCountry: 'India' }],
                        language: 'en',
                        apiKey
                    })
                });
                const data = await resp.json();
                const shipment = data.shipments && data.shipments[0];
                const states = shipment && shipment.states ? shipment.states : null;

                if (shipment && shipment.status === 'delivered') {
                    await pool.query("UPDATE orders SET status='delivered' WHERE id=$1", [req.params.id]);
                    rows[0].status = 'delivered';
                }

                await pool.query(
                    `UPDATE orders SET tracking_data=$1, tracking_updated_at=NOW() WHERE id=$2`,
                    [JSON.stringify(states), req.params.id]
                );
            } catch (err) {
                console.error('Admin tracking sync error:', err.message);
            }
        }

        res.json({ message: 'Status updated', order: rows[0] });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── DELETE /api/admin/orders/:id – permanently remove order ───────────────────
router.delete('/orders/:id', auth, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `DELETE FROM orders WHERE id = $1 RETURNING id, status, total`,
            [req.params.id]
        );
        if (!rows.length) return res.status(404).json({ error: 'Order not found' });
        res.json({ message: 'Order successfully deleted', order: rows[0] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── POST /api/admin/login ─────────────────────────────────────────────────────
router.post('/login', (req, res) => {
    const { password } = req.body;
    if (password === (process.env.ADMIN_PASSWORD || 'kripa2024')) {
        const token = crypto.randomUUID();
        validTokens.set(token, 'admin');
        return res.json({ token });
    }
    res.status(401).json({ error: 'Invalid password' });
});

// ── POST /api/admin/logout ────────────────────────────────────────────────────
router.post('/logout', auth, (req, res) => {
    const token = req.headers['x-admin-token'];
    if (token) validTokens.delete(token);
    if (req.session) {
        req.session.isAdmin = false;
        req.session.adminToken = null;
    }
    res.json({ message: 'Logged out' });
});

// ══════════════════════════════════════════════════════════════════════════════
// CATEGORIES
// ══════════════════════════════════════════════════════════════════════════════

// ── GET /api/admin/categories ─────────────────────────────────────────────────
router.get('/categories', auth, async (req, res) => {
    try {
        const { rows } = await pool.query(`SELECT id, name, description, cover_name, cover_data, parent_id, created_at FROM categories ORDER BY parent_id NULLS FIRST, name`);
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── GET /api/admin/categories/:id/cover ──────────────────────────────────────
router.get('/categories/:id/cover', async (req, res) => {
    try {
        const { rows } = await pool.query(`SELECT cover_data, cover_name FROM categories WHERE id=$1`, [req.params.id]);
        if (!rows.length || !rows[0].cover_data) return res.status(404).send('');
        const data = rows[0].cover_data.split(',');
        const mime = data[0].split(':')[1].split(';')[0];
        const buf = Buffer.from(data[1], 'base64');
        res.set('Content-Type', mime).send(buf);
    } catch (err) { res.status(500).send(''); }
});

// ── POST /api/admin/categories ────────────────────────────────────────────────
router.post('/categories', auth, express.json({ limit: '25mb' }), async (req, res) => {
    try {
        const { name, description, cover_data, cover_name, parent_id } = req.body;
        if (!name) return res.status(400).json({ error: 'Name required' });
        
        let finalCoverData = cover_data || null;
        if (finalCoverData && finalCoverData.startsWith('data:image')) {
            finalCoverData = await uploadToCloudinary(finalCoverData, 'kripa/categories');
        }

        const { rows } = await pool.query(
            `INSERT INTO categories (name, description, cover_data, cover_name, parent_id)
       VALUES ($1,$2,$3,$4,$5) RETURNING id, name, description, cover_name, parent_id, created_at`,
            [name.trim(), description || '', finalCoverData, cover_name || null, parent_id || null]
        );
        res.json(rows[0]);
    } catch (err) {
        if (err.code === '23505') return res.status(400).json({ error: 'Category already exists' });
        res.status(500).json({ error: err.message });
    }
});

// ── PUT /api/admin/categories/:id ────────────────────────────────────────────
router.put('/categories/:id', auth, express.json({ limit: '25mb' }), async (req, res) => {
    try {
        const { name, description, cover_data, cover_name, parent_id } = req.body;
        const updates = [];
        const vals = [];
        if (name) { updates.push(`name=$${vals.push(name)}`); }
        if (description !== undefined) { updates.push(`description=$${vals.push(description)}`); }
        if (cover_data) { 
            const finalCoverData = await uploadToCloudinary(cover_data, 'kripa/categories');
            updates.push(`cover_data=$${vals.push(finalCoverData)}`); 
            updates.push(`cover_name=$${vals.push(cover_name || '')}`); 
        }
        // Always update parent_id (allow setting to null for top-level)
        updates.push(`parent_id=$${vals.push(parent_id || null)}`);
        if (!updates.length) return res.status(400).json({ error: 'Nothing to update' });
        vals.push(req.params.id);
        const { rows } = await pool.query(
            `UPDATE categories SET ${updates.join(',')} WHERE id=$${vals.length} RETURNING id, name, description, cover_name`,
            vals
        );
        res.json(rows[0]);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── DELETE /api/admin/categories/:id ─────────────────────────────────────────
router.delete('/categories/:id', auth, async (req, res) => {
    try {
        const { rows } = await pool.query(`SELECT name FROM categories WHERE id=$1`, [req.params.id]);
        if (!rows.length) return res.status(404).json({ error: 'Not found' });
        await pool.query(`DELETE FROM categories WHERE id=$1`, [req.params.id]);
        res.json({ message: 'Deleted' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════════════════════════════
// PRODUCTS
// ══════════════════════════════════════════════════════════════════════════════

// ── GET /api/admin/products ───────────────────────────────────────────────────
router.get('/products', auth, async (req, res) => {
    try {
        const { rows } = await pool.query(`SELECT id, name, category, price, description, featured, stock, stock_status, is_on_sale, sale_price, available_sizes, weight_prices, available_colors, created_at FROM products ORDER BY created_at DESC`);
        res.json(rows.map(withDerivedStock));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── GET /api/admin/products/:id/images ───────────────────────────────────────
// Returns just the images array (base64) for a product
router.get('/products/:id/images', auth, async (req, res) => {
    try {
        const { rows } = await pool.query(`SELECT images FROM products WHERE id=$1`, [req.params.id]);
        if (!rows.length) return res.status(404).json({ error: 'Not found' });
        res.json({ images: rows[0].images || [] });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── POST /api/admin/products – base64 JSON body ───────────────────────────────
router.post('/products', auth, express.json({ limit: '50mb' }), async (req, res) => {
    try {
        const { name, category, price, description, featured, images, stock, stock_status, is_on_sale, sale_price, available_sizes, weight_prices, available_colors } = req.body;
        if (!name || !category) return res.status(400).json({ error: 'Name and category are required' });
        const stockVal = (stock !== undefined && stock !== '') ? parseInt(stock, 10) : null;
        const sizesArr = Array.isArray(available_sizes) && available_sizes.length ? available_sizes : null;
        const weightPricesObj = normalizeWeightPrices(weight_prices);
        const colorsArr = Array.isArray(available_colors) && available_colors.length ? available_colors : null;
        const derivedStock = deriveProductStock(weightPricesObj, stockVal, stock_status);
        const finalStock = derivedStock.stock;
        const finalStatus = derivedStock.stock_status;
        
        const finalImages = [];
        for (const img of (images || [])) {
            finalImages.push(await uploadToCloudinary(img, 'kripa/products'));
        }

        const { rows } = await pool.query(
            `INSERT INTO products (name, category, price, description, images, featured, stock, stock_status, is_on_sale, sale_price, available_sizes, weight_prices, available_colors)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
            [name, category, parseFloat(price) || 0, description || '', JSON.stringify(finalImages),
                featured === true || featured === 'true',
                finalStock,
                finalStatus,
                is_on_sale === true || is_on_sale === 'true',
                sale_price !== undefined && sale_price !== '' ? parseFloat(sale_price) : null,
                sizesArr, weightPricesObj, colorsArr]
        );
        await pool.query(`INSERT INTO categories (name) VALUES ($1) ON CONFLICT (name) DO NOTHING`, [category]);
        res.json(withDerivedStock(rows[0]));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── PUT /api/admin/products/:id ───────────────────────────────────────────────
router.put('/products/:id', auth, express.json({ limit: '50mb' }), async (req, res) => {
    try {
        const { name, category, price, description, featured, images, stock, stock_status, is_on_sale, sale_price, available_sizes, weight_prices, available_colors } = req.body;
        const existingRes = await pool.query(`SELECT * FROM products WHERE id=$1`, [req.params.id]);
        if (!existingRes.rows.length) return res.status(404).json({ error: 'Not found' });
        const existing = existingRes.rows[0];

        const salePriceVal = (sale_price !== undefined && sale_price !== '') ? parseFloat(sale_price) : null;
        const sizesArr = Array.isArray(available_sizes) ? available_sizes : null;
        const weightPricesObj = weight_prices !== undefined
            ? normalizeWeightPrices(weight_prices)
            : normalizeWeightPrices(existing.weight_prices);
        const colorsArr = Array.isArray(available_colors) ? available_colors : null;
        const stockVal = stock !== undefined ? ((stock !== '' && stock !== null) ? parseInt(stock, 10) : null) : existing.stock;
        const statusInput = stock_status !== undefined ? stock_status : existing.stock_status;
        const derivedStock = deriveProductStock(weightPricesObj, stockVal, statusInput);
        const finalStock = derivedStock.stock;
        const finalStatus = derivedStock.stock_status;

        let finalImages = null;
        if (images) {
            finalImages = [];
            for (const img of images) {
                finalImages.push(await uploadToCloudinary(img, 'kripa/products'));
            }
        }

        const { rows } = await pool.query(
            `UPDATE products SET
        name        = COALESCE($1, name),
        category    = COALESCE($2, category),
        price       = COALESCE($3, price),
        description = COALESCE($4, description),
        images      = COALESCE($5::jsonb, images),
        featured    = COALESCE($6, featured),
        stock       = $7,
        stock_status = $8,
        is_on_sale  = $9,
        sale_price  = COALESCE($10, sale_price),
        available_sizes = $11,
        available_colors = $12,
        weight_prices = $13,
        updated_at  = NOW()
       WHERE id = $14 RETURNING *`,
            [name || null, category || null, price ? parseFloat(price) : null, description || null,
            finalImages ? JSON.stringify(finalImages) : null,
            featured !== undefined ? (featured === true || featured === 'true') : null,
                finalStock, finalStatus,
            is_on_sale !== undefined ? (is_on_sale === true || is_on_sale === 'true') : null,
                salePriceVal,
                sizesArr, colorsArr, weightPricesObj,
            req.params.id]
        );
        if (!rows.length) return res.status(404).json({ error: 'Not found' });
        res.json(withDerivedStock(rows[0]));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── PATCH /api/admin/products/:id/stock – quick stock update ──────────────────
router.patch('/products/:id/stock', auth, express.json(), async (req, res) => {
    try {
        const { stock, stock_status, out_of_stock } = req.body || {};
        const existingRes = await pool.query(`SELECT * FROM products WHERE id=$1`, [req.params.id]);
        if (!existingRes.rows.length) return res.status(404).json({ error: 'Not found' });
        const existing = existingRes.rows[0];
        const allowed = ['in_stock', 'low_stock', 'out_of_stock'];
        const hasExplicitStock = stock !== undefined && stock !== '' && stock !== null;
        const explicitStock = hasExplicitStock ? parseInt(stock, 10) : null;
        let weightPrices = existing.weight_prices;

        // Quick "Out of Stock" switch: mark every weight variant as 0.
        const wantsOutOfStock = typeof out_of_stock === 'boolean'
            ? out_of_stock
            : (stock_status === 'out_of_stock' || (hasExplicitStock && explicitStock === 0));

        if (wantsOutOfStock) {
            if (weightPrices && typeof weightPrices === 'object' && !Array.isArray(weightPrices)) {
                const next = {};
                for (const key of Object.keys(weightPrices)) {
                    const v = weightPrices[key];
                    next[key] = (v && typeof v === 'object' && !Array.isArray(v)) ? { ...v, stock: 0 } : v;
                }
                weightPrices = next;
            }
            const { rows } = await pool.query(
                `UPDATE products SET stock=0, stock_status='out_of_stock', weight_prices=$1, updated_at=NOW()
                 WHERE id=$2 RETURNING id, name, stock, stock_status, weight_prices`,
                [weightPrices, req.params.id]
            );
            return res.json(withDerivedStock(rows[0]));
        }

        // Quick switch turned off (or explicit in-stock status with no quantity):
        // make all variants available/unlimited again.
        const explicitInStock = (typeof out_of_stock === 'boolean' && !out_of_stock && !hasExplicitStock)
            || (allowed.includes(stock_status) && stock_status !== 'out_of_stock' && !hasExplicitStock);
        if (explicitInStock) {
            if (weightPrices && typeof weightPrices === 'object' && !Array.isArray(weightPrices)) {
                const next = {};
                for (const key of Object.keys(weightPrices)) {
                    const v = weightPrices[key];
                    next[key] = (v && typeof v === 'object' && !Array.isArray(v)) ? { ...v, stock: null } : v;
                }
                weightPrices = next;
            }
            const { rows } = await pool.query(
                `UPDATE products SET stock=NULL, stock_status='in_stock', weight_prices=$1, updated_at=NOW()
                 WHERE id=$2 RETURNING id, name, stock, stock_status, weight_prices`,
                [weightPrices, req.params.id]
            );
            return res.json(withDerivedStock(rows[0]));
        }

        // Existing explicit numeric quantity behavior
        // Keep variant stocks consistent when a product-level stock is set directly.
        if (weightPrices && typeof weightPrices === 'object' && !Array.isArray(weightPrices)) {
            const keys = Object.keys(weightPrices).filter(k => weightPrices[k] && typeof weightPrices[k] === 'object');
            if (keys.length === 1 && explicitStock !== null && !Number.isNaN(explicitStock)) {
                weightPrices = { ...weightPrices, [keys[0]]: { ...weightPrices[keys[0]], stock: Math.max(0, explicitStock) } };
            }
        }
        const statusInput = allowed.includes(stock_status) ? stock_status : existing.stock_status;
        const derived = deriveProductStock(weightPrices, (explicitStock !== null && !Number.isNaN(explicitStock)) ? explicitStock : null, statusInput);
        const { rows } = await pool.query(
            `UPDATE products SET stock=$1, stock_status=$2, weight_prices=$3, updated_at=NOW() WHERE id=$4 RETURNING id, name, stock, stock_status, weight_prices`,
            [derived.stock, derived.stock_status, weightPrices, req.params.id]
        );
        res.json(withDerivedStock(rows[0]));
    } catch (err) { res.status(500).json({ error: err.message }); }
});
router.delete('/products/:id', auth, async (req, res) => {
    try {
        const result = await pool.query(`DELETE FROM products WHERE id=$1`, [req.params.id]);
        if (!result.rowCount) return res.status(404).json({ error: 'Not found' });
        res.json({ message: 'Deleted' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── GET /api/admin/users ──────────────────────────────────────────────────────
router.get('/users', auth, async (req, res) => {
    try {
        const { rows } = await pool.query(`SELECT id, email, name, role, created_at FROM users ORDER BY created_at DESC`);
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════════════════════════════
// COUPONS
// ══════════════════════════════════════════════════════════════════════════════
router.get('/coupons', auth, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT id, code, discount_type, discount_value, min_order, max_uses, uses_count, active, expires_at, created_at
             FROM coupons ORDER BY id DESC`
        );
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/coupons', auth, express.json(), async (req, res) => {
    try {
        const rawCode = String(req.body.code || '').trim().toUpperCase();
        if (!/^[A-Z0-9_-]{2,50}$/.test(rawCode)) {
            return res.status(400).json({ error: 'Coupon code must be 2–50 letters, numbers, - or _' });
        }

        const allowedTypes = ['percent', 'fixed', 'free_shipping'];
        const discountType = allowedTypes.includes(req.body.discount_type) ? req.body.discount_type : 'percent';
        let discountValue = discountType === 'free_shipping' ? 0 : parseFloat(req.body.discount_value);
        if (discountType !== 'free_shipping' && (!Number.isFinite(discountValue) || discountValue <= 0)) {
            return res.status(400).json({ error: 'Discount value must be greater than 0' });
        }
        if (discountType === 'percent' && discountValue > 100) {
            return res.status(400).json({ error: 'Percentage discount cannot exceed 100%' });
        }

        const minOrder = Math.max(0, parseFloat(req.body.min_order) || 0);
        const maxUsesRaw = req.body.max_uses;
        const maxUses = (maxUsesRaw !== undefined && maxUsesRaw !== null && String(maxUsesRaw).trim() !== '')
            ? Math.max(1, parseInt(maxUsesRaw, 10) || 1)
            : null;

        let expiresAt = null;
        if (req.body.expires_at && String(req.body.expires_at).trim() !== '') {
            const d = new Date(req.body.expires_at);
            if (isNaN(d.getTime())) return res.status(400).json({ error: 'Invalid expiry date' });
            expiresAt = d.toISOString();
        }

        const active = req.body.active !== false;
        const { rows } = await pool.query(
            `INSERT INTO coupons (code, discount_type, discount_value, min_order, max_uses, active, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             RETURNING *`,
            [rawCode, discountType, discountValue, minOrder, maxUses, active, expiresAt]
        );
        res.status(201).json(rows[0]);
    } catch (err) {
        if (err.code === '23505') return res.status(400).json({ error: 'A coupon with this code already exists' });
        res.status(500).json({ error: err.message });
    }
});

router.patch('/coupons/:id', auth, express.json(), async (req, res) => {
    try {
        const active = Boolean(req.body.active);
        const { rows } = await pool.query(
            `UPDATE coupons SET active = $1 WHERE id = $2 RETURNING *`,
            [active, req.params.id]
        );
        if (!rows.length) return res.status(404).json({ error: 'Coupon not found' });
        res.json(rows[0]);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/coupons/:id', auth, async (req, res) => {
    try {
        const { rowCount } = await pool.query(`DELETE FROM coupons WHERE id = $1`, [req.params.id]);
        if (!rowCount) return res.status(404).json({ error: 'Coupon not found' });
        res.json({ message: 'Deleted' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── POST /api/admin/push/send ─────────────────────────────────────────────────
router.post('/push/send', auth, express.json(), async (req, res) => {
    try {
        const payload = req.body;
        if (!payload.title || !payload.body) {
            return res.status(400).json({ error: 'Title and body are required' });
        }
        const successCount = await pushRouter.broadcast(payload);
        res.json({ message: `Push sent successfully to ${successCount} devices`, count: successCount });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── GET /api/admin/stats (admin revenue & metrics dashboard) ──────────────────
router.get('/stats', auth, async (req, res) => {
    try {
        const [orders, products, users, revenue] = await Promise.all([
            pool.query(`SELECT COUNT(*), status FROM orders GROUP BY status`),
            pool.query(`SELECT COUNT(*) FROM products`),
            pool.query(`SELECT COUNT(*) FROM users`),
            pool.query(`SELECT COALESCE(SUM(total),0) AS revenue FROM orders WHERE status IN ('paid','delivered','shipped')`)
        ]);
        const statusMap = {};
        orders.rows.forEach(r => statusMap[r.status] = parseInt(r.count));
        res.json({
            totalOrders: Object.values(statusMap).reduce((a, b) => a + b, 0),
            pending: statusMap.pending || 0,
            revenue: parseFloat(revenue.rows[0].revenue),
            products: parseInt(products.rows[0].count),
            users: parseInt(users.rows[0].count)
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
module.exports.validTokens = validTokens;
