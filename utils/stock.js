/**
 * Shared stock helpers.
 *
 * Product-level stock/status is derived from the per-variant (weight) stock
 * values stored in `weight_prices`:
 *   - Every variant with a numeric stock -> sum them (0 = out of stock).
 *   - Any variant with no stock limit (null / blank) -> product is unlimited.
 *   - No variant stock tracking at all -> fall back to the top-level stock.
 */

const LOW_STOCK_THRESHOLD = 5;

function parseStockNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? Math.max(0, n) : null;
}

function deriveProductStock(weightPrices, fallbackStock = null, fallbackStatus = null) {
    let trackedVariants = 0;
    let untrackedVariants = 0;
    let total = 0;

    if (weightPrices && typeof weightPrices === 'object' && !Array.isArray(weightPrices)) {
        for (const key of Object.keys(weightPrices)) {
            const variant = weightPrices[key];
            if (!variant || typeof variant !== 'object' || Array.isArray(variant)) continue;
            if (variant.stock === null || variant.stock === undefined || variant.stock === '') {
                untrackedVariants++;
                continue;
            }
            const stock = parseStockNumber(variant.stock);
            if (stock === null) {
                untrackedVariants++;
            } else {
                trackedVariants++;
                total += stock;
            }
        }
    }

    if (trackedVariants > 0) {
        // A variant without a stock limit means the product can still be ordered.
        if (untrackedVariants > 0) {
            return { stock: null, stock_status: 'in_stock' };
        }
        const status = total <= 0
            ? 'out_of_stock'
            : (total <= LOW_STOCK_THRESHOLD ? 'low_stock' : 'in_stock');
        return { stock: total, stock_status: status };
    }

    // No variant-level stock tracking – use the product-level stock/status.
    const stock = parseStockNumber(fallbackStock);
    if (stock === 0) return { stock: 0, stock_status: 'out_of_stock' };
    if (stock !== null) {
        return {
            stock,
            stock_status: stock <= LOW_STOCK_THRESHOLD ? 'low_stock' : 'in_stock'
        };
    }
    if (fallbackStatus === 'out_of_stock') {
        return { stock: null, stock_status: 'out_of_stock' };
    }
    return { stock: null, stock_status: 'in_stock' };
}

function withDerivedStock(product) {
    if (!product) return product;
    const derived = deriveProductStock(product.weight_prices, product.stock, product.stock_status);
    return { ...product, ...derived };
}

function normalizeWeightPrices(weightPrices) {
    if (!weightPrices || typeof weightPrices !== 'object' || Array.isArray(weightPrices)) return null;
    const out = {};
    for (const key of Object.keys(weightPrices)) {
        const variant = weightPrices[key];
        if (variant && typeof variant === 'object' && !Array.isArray(variant)) {
            const stock = parseStockNumber(variant.stock);
            out[key] = { ...variant, stock };
        } else {
            out[key] = variant;
        }
    }
    return Object.keys(out).length ? out : null;
}

module.exports = {
    LOW_STOCK_THRESHOLD,
    parseStockNumber,
    deriveProductStock,
    withDerivedStock,
    normalizeWeightPrices
};
