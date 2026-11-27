import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import fs from 'node:fs';

export interface PdfInvoiceData {
  invoice: {
    id: string;
    invoice_number: string;
    order_id: string;
    order_number?: string;
    date?: string;
    pickup_date?: string;
    subtotal: number;
    delivery_charge: number;
    tax_amount: number;
    discount_amount: number;
    final_total: number;
    amount_paid: number;
    outstanding_balance: number;
    payment_status: string;
    expected_payment_date?: string | null;
    credit_notes?: string | null;
    previous_due?: number;
    total_with_previous_due?: number;
    shop_name?: string;
    shop_code?: string;
    shop_phone?: string;
    shop_address?: string;
    shop_gst?: string | null;
    shop_upi?: string | null;
    shop_payment_qr?: string | null;
    laundry_logo?: string | null;
    customer_name: string;
    customer_mobile: string;
    customer_email?: string | null;
    pickup_address?: string;
    delivery_address?: string;
    customer_area?: string;
    flat_number?: string | null;
    building_name?: string | null;
  };
  items: Array<{
    item_name: string;
    quantity: number;
    rate: number;
    line_total: number;
    unit?: string;
    weight_kg?: number | null;
    weight_display?: string | null;
    sq_ft?: number | null;
    sq_ft_length?: number | null;
    sq_ft_width?: number | null;
    notes?: string | null;
  }>;
  payments: Array<{
    amount: number;
    payment_method: string;
    transaction_reference?: string | null;
    created_at?: string;
  }>;
}

const DEJAVU_REGULAR = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
const DEJAVU_BOLD = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';

function decodeDataUrlBuffer(dataUrl?: string | null): Buffer | null {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const trimmed = dataUrl.trim();
  const match = /^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i.exec(trimmed);
  if (!match) return null;
  const format = match[1].toLowerCase();
  if (format === 'webp') return null; // pdfkit natively supports png & jpeg buffers
  try {
    return Buffer.from(match[2], 'base64');
  } catch {
    return null;
  }
}

export async function generateInvoicePdfBuffer(bundle: PdfInvoiceData): Promise<Buffer> {
  const { invoice, items, payments } = bundle;
  const hasDejaVu = fs.existsSync(DEJAVU_REGULAR) && fs.existsSync(DEJAVU_BOLD);
  const currencyPrefix = hasDejaVu ? '₹' : 'Rs.';

  const fmtMoney = (val: number | undefined | null) =>
    `${currencyPrefix}${(Number(val) || 0).toFixed(2)}`;

  const previousDue = Number(invoice.previous_due) || 0;
  const currentBillTotal = Number(invoice.final_total) || 0;
  const currentBillPaid = Number(invoice.amount_paid) || 0;
  const currentBillRemaining = Number(invoice.outstanding_balance) || 0;
  const totalPayable = currentBillTotal + previousDue;
  const totalCombinedDue =
    invoice.total_with_previous_due !== undefined
      ? Number(invoice.total_with_previous_due)
      : Math.max(0, Math.round((currentBillRemaining + previousDue) * 100) / 100);

  // Prepare QR Scanner image buffer (prefer shop's uploaded payment_qr, fallback to dynamic UPI QR)
  let qrBuffer: Buffer | null = decodeDataUrlBuffer(invoice.shop_payment_qr);
  let qrSource: 'uploaded' | 'upi_auto' | 'none' = qrBuffer ? 'uploaded' : 'none';

  if (!qrBuffer && invoice.shop_upi && invoice.shop_upi.trim()) {
    try {
      const upiAmt = totalCombinedDue > 0 ? totalCombinedDue.toFixed(2) : '';
      const upiUri = `upi://pay?pa=${encodeURIComponent(invoice.shop_upi.trim())}&pn=${encodeURIComponent(
        invoice.shop_name || 'Friends Laundry'
      )}&tn=${encodeURIComponent(`Bill ${invoice.invoice_number}`)}${upiAmt ? `&am=${upiAmt}` : ''}&cu=INR`;
      qrBuffer = await QRCode.toBuffer(upiUri, {
        type: 'png',
        width: 260,
        margin: 1,
        color: { dark: '#0f172a', light: '#ffffff' }
      });
      qrSource = 'upi_auto';
    } catch {
      qrBuffer = null;
      qrSource = 'none';
    }
  }

  const logoBuffer = decodeDataUrlBuffer(invoice.laundry_logo);

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 36,
      info: {
        Title: `Invoice ${invoice.invoice_number} - Friends Laundry & Dry Cleaners`,
        Author: invoice.shop_name || 'Friends Laundry & Dry Cleaners',
        Subject: `Tax Invoice for Order ${invoice.order_number || ''}`
      }
    });

    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const fontRegular = hasDejaVu ? 'DejaVuSans' : 'Helvetica';
    const fontBold = hasDejaVu ? 'DejaVuSans-Bold' : 'Helvetica-Bold';
    if (hasDejaVu) {
      doc.registerFont('DejaVuSans', DEJAVU_REGULAR);
      doc.registerFont('DejaVuSans-Bold', DEJAVU_BOLD);
    }

    const pageLeft = 36;
    const pageRight = 595.28 - 36;
    const contentWidth = pageRight - pageLeft; // ~523.28

    // Top Accent Strip
    doc.rect(0, 0, 595.28, 10).fill('#0369a1');

    // HEADER BAND
    let y = 26;
    const logoSize = 48;
    let brandTextX = pageLeft;

    if (logoBuffer) {
      try {
        doc.save();
        doc.roundedRect(pageLeft, y, logoSize, logoSize, 10).clip();
        doc.image(logoBuffer, pageLeft, y, { fit: [logoSize, logoSize], align: 'center', valign: 'center' });
        doc.restore();
        doc.roundedRect(pageLeft, y, logoSize, logoSize, 10).lineWidth(1).strokeColor('#bae6fd').stroke();
        brandTextX = pageLeft + logoSize + 12;
      } catch {
        brandTextX = pageLeft;
      }
    } else {
      // Crisp FLD monogram badge
      doc.roundedRect(pageLeft, y, logoSize, logoSize, 10).fill('#0369a1');
      doc.font(fontBold).fontSize(15).fillColor('#ffffff').text('FLD', pageLeft, y + 15, {
        width: logoSize,
        align: 'center'
      });
      brandTextX = pageLeft + logoSize + 12;
    }

    // Left Brand Info
    const leftBlockWidth = 285;
    doc.font(fontBold).fontSize(9).fillColor('#0284c7').text('FRIENDS LAUNDRY & DRY CLEANERS', brandTextX, y);
    doc
      .font(fontBold)
      .fontSize(13)
      .fillColor('#0f172a')
      .text(invoice.shop_name || 'Friends Laundry & Dry Cleaners', brandTextX, y + 12, {
        width: leftBlockWidth
      });

    let infoY = doc.y + 3;
    doc
      .font(fontRegular)
      .fontSize(8.5)
      .fillColor('#475569')
      .text(
        invoice.shop_address || 'Pune, Maharashtra',
        brandTextX,
        infoY,
        { width: leftBlockWidth }
      );
    infoY = doc.y + 3;

    const contactParts: string[] = [];
    if (invoice.shop_phone) contactParts.push(`Ph: ${invoice.shop_phone}`);
    if (invoice.shop_gst) contactParts.push(`GSTIN: ${invoice.shop_gst}`);
    if (contactParts.length > 0) {
      doc.font(fontRegular).fontSize(8.5).fillColor('#334155').text(contactParts.join('   |   '), brandTextX, infoY, {
        width: leftBlockWidth
      });
      infoY = doc.y + 2;
    }
    if (invoice.shop_upi) {
      doc.font(fontBold).fontSize(8.5).fillColor('#0369a1').text(`UPI ID: ${invoice.shop_upi}`, brandTextX, infoY, {
        width: leftBlockWidth
      });
      infoY = doc.y + 2;
    }

    // Right Invoice Metadata Box
    const metaBoxW = 168;
    const metaBoxX = pageRight - metaBoxW;
    doc.roundedRect(metaBoxX, y, metaBoxW, 82, 8).fillAndStroke('#f0f9ff', '#bae6fd');

    doc.roundedRect(metaBoxX + 10, y + 8, metaBoxW - 20, 17, 4).fill('#0369a1');
    doc.font(fontBold).fontSize(8.5).fillColor('#ffffff').text('OFFICIAL TAX INVOICE', metaBoxX + 10, y + 12, {
      width: metaBoxW - 20,
      align: 'center'
    });

    doc.font(fontBold).fontSize(9.5).fillColor('#0f172a').text(invoice.invoice_number, metaBoxX + 10, y + 30, {
      width: metaBoxW - 20,
      align: 'center'
    });
    doc
      .font(fontRegular)
      .fontSize(8)
      .fillColor('#475569')
      .text(`Order #: ${invoice.order_number || '-'}`, metaBoxX + 10, y + 44, {
        width: metaBoxW - 20,
        align: 'center'
      });
    doc
      .font(fontRegular)
      .fontSize(8)
      .fillColor('#475569')
      .text(`Date: ${invoice.date || new Date().toISOString().split('T')[0]}`, metaBoxX + 10, y + 55, {
        width: metaBoxW - 20,
        align: 'center'
      });

    // Payment Status Pill inside meta box
    const isPaid = invoice.payment_status === 'paid' && totalCombinedDue <= 0;
    const isPartial = invoice.payment_status === 'partially_paid' || (currentBillPaid > 0 && totalCombinedDue > 0);
    const statusBg = isPaid ? '#dcfce7' : isPartial ? '#fef3c7' : '#ffe4e6';
    const statusFg = isPaid ? '#166534' : isPartial ? '#92400e' : '#9f1239';
    const statusLabel = isPaid ? 'PAID IN FULL' : isPartial ? 'PARTIALLY PAID' : 'PAYMENT DUE';

    doc.roundedRect(metaBoxX + 28, y + 66, metaBoxW - 56, 12, 4).fill(statusBg);
    doc.font(fontBold).fontSize(7).fillColor(statusFg).text(statusLabel, metaBoxX + 28, y + 68.5, {
      width: metaBoxW - 56,
      align: 'center'
    });

    y = Math.max(infoY, y + 86) + 10;
    doc.moveTo(pageLeft, y).lineTo(pageRight, y).lineWidth(1).strokeColor('#e2e8f0').stroke();
    y += 10;

    // CUSTOMER & ADDRESS SPLIT CARD
    const cardH = 66;
    doc.roundedRect(pageLeft, y, contentWidth, cardH, 8).fillAndStroke('#f8fafc', '#e2e8f0');

    // Left: Billed To
    doc.font(fontBold).fontSize(7.5).fillColor('#0369a1').text('BILLED TO (CUSTOMER)', pageLeft + 12, y + 9);
    doc.font(fontBold).fontSize(10.5).fillColor('#0f172a').text(invoice.customer_name || 'Customer', pageLeft + 12, y + 21, {
      width: 230
    });
    doc.font(fontRegular).fontSize(8.5).fillColor('#334155').text(`Mobile: ${invoice.customer_mobile || '-'}`, pageLeft + 12, y + 36, {
      width: 230
    });
    if (invoice.customer_email) {
      doc.font(fontRegular).fontSize(8).fillColor('#64748b').text(invoice.customer_email, pageLeft + 12, y + 48, {
        width: 230
      });
    }

    // Vertical divider
    doc.moveTo(pageLeft + 252, y + 8).lineTo(pageLeft + 252, y + cardH - 8).lineWidth(0.75).strokeColor('#cbd5e1').stroke();

    // Right: Delivery Address
    const rightColX = pageLeft + 264;
    const rightColW = contentWidth - 276;
    doc.font(fontBold).fontSize(7.5).fillColor('#0369a1').text('DELIVERY / PICKUP ADDRESS', rightColX, y + 9);
    const fullAddr = [
      invoice.flat_number ? `Flat ${invoice.flat_number}` : '',
      invoice.building_name || '',
      invoice.delivery_address || invoice.pickup_address || 'Counter Pickup',
      invoice.customer_area ? `(${invoice.customer_area})` : ''
    ]
      .filter(Boolean)
      .join(', ');
    doc.font(fontRegular).fontSize(8.5).fillColor('#334155').text(fullAddr, rightColX, y + 21, {
      width: rightColW,
      height: 30,
      ellipsis: true
    });
    if (invoice.expected_payment_date) {
      doc.font(fontBold).fontSize(8).fillColor('#b45309').text(`Due Date: ${invoice.expected_payment_date}`, rightColX, y + 51, {
        width: rightColW
      });
    }

    y += cardH + 14;

    // GARMENT ITEMS TABLE
    const colWidths = {
      idx: 26,
      desc: 238,
      qty: 95,
      rate: 78,
      total: contentWidth - (26 + 238 + 95 + 78) // ~86.28
    };

    const drawTableHeader = (topY: number) => {
      doc.roundedRect(pageLeft, topY, contentWidth, 22, 4).fill('#0f172a');
      doc.font(fontBold).fontSize(8).fillColor('#ffffff');
      let cx = pageLeft + 6;
      doc.text('#', cx, topY + 7, { width: colWidths.idx - 6 });
      cx += colWidths.idx;
      doc.text('GARMENT / SERVICE DESCRIPTION', cx, topY + 7, { width: colWidths.desc - 8 });
      cx += colWidths.desc;
      doc.text('QTY / MEASURE', cx, topY + 7, { width: colWidths.qty - 6, align: 'center' });
      cx += colWidths.qty;
      doc.text('RATE', cx, topY + 7, { width: colWidths.rate - 6, align: 'right' });
      cx += colWidths.rate;
      doc.text('AMOUNT', cx, topY + 7, { width: colWidths.total - 10, align: 'right' });
      return topY + 24;
    };

    y = drawTableHeader(y);

    if (items.length === 0) {
      doc.rect(pageLeft, y, contentWidth, 26).fill('#f8fafc');
      doc.font(fontRegular).fontSize(8.5).fillColor('#64748b').text('No garment line items recorded yet.', pageLeft, y + 8, {
        width: contentWidth,
        align: 'center'
      });
      y += 28;
    } else {
      items.forEach((item, idx) => {
        const isWeight = item.unit === 'kg' || Boolean(item.weight_display && item.weight_display.length > 0);
        const isSqFt = item.unit === 'sq_ft' || Number(item.sq_ft) > 0;

        let subDesc = '';
        if (isSqFt && item.sq_ft_length && item.sq_ft_width) {
          subDesc = `Size: ${item.sq_ft_length} ft × ${item.sq_ft_width} ft (${item.sq_ft} sq.ft)`;
        } else if (item.notes) {
          subDesc = item.notes;
        }

        const rowH = subDesc ? 30 : 22;

        // Check page break
        if (y + rowH > 770) {
          doc.addPage();
          y = 36;
          y = drawTableHeader(y);
        }

        if (idx % 2 === 1) {
          doc.rect(pageLeft, y, contentWidth, rowH).fill('#f8fafc');
        }

        const qtyLabel = isWeight
          ? item.weight_display || `${item.weight_kg || 0} kg`
          : isSqFt
          ? `${item.sq_ft || 0} sq.ft`
          : `${item.quantity} pcs`;

        const rateSuffix = isWeight ? '/kg' : isSqFt ? '/sq.ft' : '';

        let cx = pageLeft + 6;
        doc.font(fontRegular).fontSize(8.5).fillColor('#64748b').text(String(idx + 1), cx, y + 6, { width: colWidths.idx - 6 });
        cx += colWidths.idx;

        doc.font(fontBold).fontSize(8.5).fillColor('#0f172a').text(item.item_name || 'Garment', cx, y + 5, {
          width: colWidths.desc - 8,
          ellipsis: true
        });
        if (subDesc) {
          doc.font(fontRegular).fontSize(7.2).fillColor('#64748b').text(subDesc, cx, y + 16.5, {
            width: colWidths.desc - 8,
            ellipsis: true
          });
        }
        cx += colWidths.desc;

        doc.font(fontRegular).fontSize(8.5).fillColor('#334155').text(qtyLabel, cx, y + 6, {
          width: colWidths.qty - 6,
          align: 'center'
        });
        cx += colWidths.qty;

        doc.font(fontRegular).fontSize(8.5).fillColor('#334155').text(`${fmtMoney(item.rate)}${rateSuffix}`, cx, y + 6, {
          width: colWidths.rate - 6,
          align: 'right'
        });
        cx += colWidths.rate;

        doc.font(fontBold).fontSize(8.5).fillColor('#0f172a').text(fmtMoney(item.line_total), cx, y + 6, {
          width: colWidths.total - 10,
          align: 'right'
        });

        doc.moveTo(pageLeft, y + rowH).lineTo(pageRight, y + rowH).lineWidth(0.5).strokeColor('#e2e8f0').stroke();
        y += rowH;
      });
    }

    y += 14;

    // Ensure enough room (~210pt) for Payment Scanner + Financial Summary block + Footer
    if (y + 215 > 800) {
      doc.addPage();
      y = 36;
    }

    const lowerStartY = y;
    const scannerBoxW = 248;
    const summaryBoxX = pageLeft + scannerBoxW + 14;
    const summaryBoxW = contentWidth - scannerBoxW - 14;

    // LEFT COLUMN: SHOP PAYMENT SCANNER QR + PAYMENT HISTORY
    const scannerCardH = qrBuffer ? 172 : 112;
    doc.roundedRect(pageLeft, lowerStartY, scannerBoxW, scannerCardH, 10).fillAndStroke('#f0f9ff', '#7dd3fc');
    doc.roundedRect(pageLeft, lowerStartY, scannerBoxW, 22, 8).fill('#0369a1');
    // Cover bottom corners of header strip so only top corners look rounded
    doc.rect(pageLeft, lowerStartY + 12, scannerBoxW, 10).fill('#0369a1');

    doc.font(fontBold).fontSize(8).fillColor('#ffffff').text('SCAN & PAY (SHOP PAYMENT SCANNER)', pageLeft, lowerStartY + 7, {
      width: scannerBoxW,
      align: 'center'
    });

    if (qrBuffer) {
      const qrBoxSize = 108;
      const qrX = pageLeft + (scannerBoxW - qrBoxSize) / 2;
      const qrY = lowerStartY + 29;
      doc.roundedRect(qrX - 4, qrY - 4, qrBoxSize + 8, qrBoxSize + 8, 6).fillAndStroke('#ffffff', '#bae6fd');
      try {
        doc.image(qrBuffer, qrX, qrY, { fit: [qrBoxSize, qrBoxSize], align: 'center', valign: 'center' });
      } catch {
        // Ignore broken buffer gracefully
      }
      const labelY = qrY + qrBoxSize + 9;
      if (invoice.shop_upi) {
        doc.font(fontBold).fontSize(8).fillColor('#0f172a').text(`UPI ID: ${invoice.shop_upi}`, pageLeft + 10, labelY, {
          width: scannerBoxW - 20,
          align: 'center'
        });
      }
      doc
        .font(fontRegular)
        .fontSize(7)
        .fillColor('#0369a1')
        .text(
          qrSource === 'uploaded'
            ? 'GPay • PhonePe • Paytm • BHIM UPI'
            : 'Auto UPI QR • Scan with any UPI App',
          pageLeft + 10,
          labelY + (invoice.shop_upi ? 11 : 2),
          { width: scannerBoxW - 20, align: 'center' }
        );
    } else {
      doc
        .font(fontRegular)
        .fontSize(8)
        .fillColor('#334155')
        .text(
          invoice.shop_upi
            ? `UPI ID: ${invoice.shop_upi}\nPay via GPay / PhonePe / Paytm or Cash.`
            : 'Pay via Cash or ask our delivery partner / shop counter for Payment QR.',
          pageLeft + 14,
          lowerStartY + 40,
          { width: scannerBoxW - 28, align: 'center' }
        );
    }

    // Recent Payments mini-list below Scanner card
    let leftBottomY = lowerStartY + scannerCardH + 8;
    if (payments.length > 0) {
      doc.font(fontBold).fontSize(7.5).fillColor('#475569').text('RECORDED PAYMENTS:', pageLeft, leftBottomY);
      leftBottomY += 11;
      for (const p of payments.slice(0, 4)) {
        const dt = p.created_at ? p.created_at.split('T')[0] : '';
        doc
          .font(fontRegular)
          .fontSize(7.5)
          .fillColor('#334155')
          .text(`• ${String(p.payment_method || 'cash').toUpperCase()} (${dt})`, pageLeft + 2, leftBottomY, {
            width: 160
          });
        doc
          .font(fontBold)
          .fontSize(7.5)
          .fillColor('#15803d')
          .text(fmtMoney(p.amount), pageLeft + 162, leftBottomY, {
            width: scannerBoxW - 166,
            align: 'right'
          });
        leftBottomY += 11;
      }
    }

    // RIGHT COLUMN: FINANCIAL LEDGER SUMMARY
    doc.roundedRect(summaryBoxX, lowerStartY, summaryBoxW, 172, 10).fillAndStroke('#f8fafc', '#cbd5e1');
    let sy = lowerStartY + 12;

    const addSummaryRow = (label: string, value: string, opts?: { bold?: boolean; color?: string; size?: number }) => {
      doc
        .font(opts?.bold ? fontBold : fontRegular)
        .fontSize(opts?.size || 8.5)
        .fillColor(opts?.color || '#334155')
        .text(label, summaryBoxX + 12, sy, { width: summaryBoxW - 104 });
      doc
        .font(opts?.bold ? fontBold : fontRegular)
        .fontSize(opts?.size || 8.5)
        .fillColor(opts?.color || '#0f172a')
        .text(value, summaryBoxX + summaryBoxW - 94, sy, { width: 82, align: 'right' });
      sy += 16;
    };

    addSummaryRow('Items Subtotal:', fmtMoney(invoice.subtotal));
    if (Number(invoice.delivery_charge) > 0) {
      addSummaryRow('Delivery Fee:', fmtMoney(invoice.delivery_charge));
    }
    if (Number(invoice.discount_amount) > 0) {
      addSummaryRow('Discount:', `-${fmtMoney(invoice.discount_amount)}`, { color: '#15803d' });
    }

    doc.moveTo(summaryBoxX + 12, sy - 2).lineTo(summaryBoxX + summaryBoxW - 12, sy - 2).lineWidth(0.6).strokeColor('#cbd5e1').stroke();
    sy += 4;

    addSummaryRow('Current Order Bill:', fmtMoney(currentBillTotal), { bold: true, color: '#0f172a', size: 9 });
    if (previousDue > 0) {
      addSummaryRow('Previous Unpaid Due:', fmtMoney(previousDue), { bold: true, color: '#be123c', size: 9 });
    }

    doc.moveTo(summaryBoxX + 12, sy - 2).lineTo(summaryBoxX + summaryBoxW - 12, sy - 2).lineWidth(1.2).strokeColor('#0f172a').stroke();
    sy += 4;

    addSummaryRow('Total Payable:', fmtMoney(totalPayable), { bold: true, color: '#0f172a', size: 9.5 });
    addSummaryRow('Amount Paid:', fmtMoney(currentBillPaid), { bold: true, color: '#15803d', size: 9 });

    // Highlighted Remaining Due Box
    const dueBg = totalCombinedDue > 0 ? '#fef3c7' : '#dcfce7';
    const dueBorder = totalCombinedDue > 0 ? '#f59e0b' : '#22c55e';
    const dueTextCol = totalCombinedDue > 0 ? '#92400e' : '#166534';
    doc.roundedRect(summaryBoxX + 10, sy + 2, summaryBoxW - 20, 26, 6).fillAndStroke(dueBg, dueBorder);
    doc
      .font(fontBold)
      .fontSize(9.5)
      .fillColor(dueTextCol)
      .text(totalCombinedDue > 0 ? 'BALANCE DUE:' : 'SETTLED DUE:', summaryBoxX + 18, sy + 9.5, {
        width: summaryBoxW - 114
      });
    doc
      .font(fontBold)
      .fontSize(11)
      .fillColor(dueTextCol)
      .text(fmtMoney(totalCombinedDue), summaryBoxX + summaryBoxW - 102, sy + 8.5, {
        width: 84,
        align: 'right'
      });

    // Credit Note if present
    let footerStartY = Math.max(leftBottomY, lowerStartY + 178) + 12;
    if (invoice.credit_notes) {
      doc.roundedRect(pageLeft, footerStartY, contentWidth, 24, 6).fillAndStroke('#fffbeb', '#fde68a');
      doc
        .font(fontBold)
        .fontSize(7.5)
        .fillColor('#92400e')
        .text(`Note: ${invoice.credit_notes}`, pageLeft + 10, footerStartY + 7, { width: contentWidth - 20 });
      footerStartY += 32;
    }

    // FOOTER
    const footerY = Math.max(footerStartY + 6, 755);
    doc.moveTo(pageLeft, footerY).lineTo(pageRight, footerY).lineWidth(0.75).strokeColor('#e2e8f0').stroke();
    doc
      .font(fontBold)
      .fontSize(8.5)
      .fillColor('#0f172a')
      .text('Thank you for choosing Friends Laundry & Dry Cleaners!', pageLeft, footerY + 8, {
        width: contentWidth,
        align: 'center'
      });
    doc
      .font(fontRegular)
      .fontSize(7.5)
      .fillColor('#64748b')
      .text(
        'Please verify your invoice and garments upon delivery. Report any discrepancies within 48 hours. Computer-generated invoice.',
        pageLeft,
        footerY + 21,
        { width: contentWidth, align: 'center' }
      );

    doc.end();
  });
}
