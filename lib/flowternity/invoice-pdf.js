import { jsPDF } from 'jspdf';
import { jsPDF } from 'jspdf';
import { MEMBERSHIPS } from './config';

// Generate professional invoice PDF
export async function generateInvoicePDF(payment, user) {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 15;
  let yPosition = margin;
  
  // Helper: add page break if needed
  const ensureSpace = (neededHeight) => {
    if (yPosition + neededHeight > pageHeight - 20) {
      doc.addPage();
      yPosition = margin;
    }
  };
  
  // ---- HEADER ----
  doc.setFillColor(31, 41, 55); // dark slate (matches performance-pdf)
  doc.rect(0, 0, pageWidth, 45, 'F');
  
  doc.setFont('Helvetica', 'bold');
  doc.setFontSize(24);
  doc.setTextColor(212, 255, 36); // lime
  doc.text('FLOWTERNITY ACADEMY', margin, 20);
  
  doc.setFont('Helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(180, 180, 180);
  doc.text('Professional Sports Training & Development', margin, 28);
  doc.text('Invoice • ' + new Date().toLocaleDateString('en-IN'), pageWidth - 60, 28);
  
  yPosition = 60;
  
  // ---- INVOICE HEADER INFO ----
  doc.setFont('Helvetica', 'bold');
  doc.setFontSize(14);
  doc.setTextColor(31, 41, 55);
  doc.text('INVOICE', margin, yPosition);
  
  yPosition += 12;
  
  doc.setFont('Helvetica', 'normal');
  doc.setFontSize(10);
  doc.setTextColor(80, 80, 80);
  
  const invoiceNumber = `INV-${payment.ref}`;
  const invoiceDate = new Date(payment.created_at).toLocaleDateString('en-IN');
  const invoiceTime = new Date(payment.created_at).toLocaleTimeString('en-IN');
  
  // Two column layout: left side invoice details, right side status
  doc.text(`Invoice #: ${invoiceNumber}`, margin, yPosition);
  doc.text(`Date: ${invoiceDate}`, margin, yPosition + 7);
  doc.text(`Time: ${invoiceTime}`, margin, yPosition + 14);
  
  // Status badge on right
  doc.setFont('Helvetica', 'bold');
  doc.setFontSize(10);
  
  const statusColors = {
    pending: { bg: [255, 193, 7], text: [0, 0, 0] }, // amber
    completed: { bg: [76, 175, 80], text: [255, 255, 255] }, // green
    failed: { bg: [244, 67, 54], text: [255, 255, 255] }, // red
    refunded: { bg: [158, 158, 158], text: [255, 255, 255] }, // grey
  };
  
  const statusColor = statusColors[payment.status] || statusColors.pending;
  doc.setFillColor(...statusColor.bg);
  doc.rect(pageWidth - margin - 60, yPosition - 3, 60, 10, 'F');
  
  doc.setTextColor(...statusColor.text);
  doc.text(`Status: ${payment.status.toUpperCase()}`, pageWidth - margin - 55, yPosition + 4);
  
  yPosition += 25;
  
  // ---- BILL TO SECTION ----
  doc.setTextColor(31, 41, 55);
  doc.setFont('Helvetica', 'bold');
  doc.setFontSize(11);
  doc.text('BILL TO', margin, yPosition);
  
  yPosition += 8;
  
  doc.setFont('Helvetica', 'normal');
  doc.setFontSize(10);
  doc.setTextColor(80, 80, 80);
  
  doc.text(`Name: ${user?.name || 'N/A'}`, margin, yPosition);
  doc.text(`Email: ${user?.email || payment.user_email}`, margin, yPosition + 7);
  doc.text(`Phone: ${user?.phone || 'N/A'}`, margin, yPosition + 14);
  
  yPosition += 25;
  
  // ---- ITEMIZED BREAKDOWN TABLE ----
  doc.setTextColor(31, 41, 55);
  doc.setFont('Helvetica', 'bold');
  doc.setFontSize(11);
  doc.text('INVOICE DETAILS', margin, yPosition);
  
  yPosition += 10;
  
  // Table header
  doc.setFillColor(240, 240, 240);
  doc.rect(margin, yPosition, pageWidth - 2 * margin, 8, 'F');
  
  doc.setFont('Helvetica', 'bold');
  doc.setFontSize(9);
  doc.setTextColor(50, 50, 50);
  
  const col1X = margin + 5;
  const col2X = margin + 100;
  const col3X = pageWidth - margin - 40;
  const col4X = pageWidth - margin - 20;
  
  doc.text('Description', col1X, yPosition + 6);
  doc.text('Qty', col2X, yPosition + 6);
  doc.text('Unit Price', col3X, yPosition + 6);
  doc.text('Amount', col4X, yPosition + 6);
  
  yPosition += 10;
  
  // Parse payment details
  const membership = MEMBERSHIPS.find(m => m.id === payment.membership_id);
  const membershipName = membership?.name || 'Membership';
  const membershipDuration = membership?.duration_months ? `(${membership.duration_months}M)` : '';
  const membershipPrice = membership?.price || payment.amount;
  
  // Line items
  const lineItems = [];
  let subtotal = 0;
  
  // 1. Membership
  lineItems.push({
    description: `${membershipName} ${membershipDuration}`,
    qty: 1,
    unitPrice: membershipPrice,
    amount: membershipPrice,
  });
  subtotal += membershipPrice;
  
  // 2. Enrollment Fee (if applicable - based on payment.enrollment_fee)
  if (payment.enrollment_fee && payment.enrollment_fee > 0) {
    lineItems.push({
      description: 'Enrollment Fee (Jersey)',
      qty: 1,
      unitPrice: payment.enrollment_fee,
      amount: payment.enrollment_fee,
    });
    subtotal += payment.enrollment_fee;
  }
  
  // 3. Coupon Discount (if applicable)
  let discountAmount = 0;
  if (payment.coupon_code) {
    // Extract discount from the difference between subtotal and amount paid
    discountAmount = subtotal - payment.amount;
    if (discountAmount > 0) {
      lineItems.push({
        description: `Discount (${payment.coupon_code})`,
        qty: 1,
        unitPrice: -discountAmount,
        amount: -discountAmount,
      });
    }
  }
  
  // Draw line items
  doc.setFont('Helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(80, 80, 80);
  
  lineItems.forEach((item, idx) => {
    const lineHeight = 7;
    if (yPosition + lineHeight > pageHeight - 30) {
      doc.addPage();
      yPosition = margin;
    }
    
    const isDiscount = item.amount < 0;
    const textColor = isDiscount ? [220, 53, 69] : [80, 80, 80]; // red for discount
    doc.setTextColor(...textColor);
    
    doc.text(item.description, col1X, yPosition);
    doc.text(String(item.qty), col2X, yPosition);
    doc.text(`₹${Math.abs(item.unitPrice).toLocaleString('en-IN')}`, col3X, yPosition, { align: 'right' });
    doc.text(`₹${Math.abs(item.amount).toLocaleString('en-IN')}`, col4X, yPosition, { align: 'right' });
    
    yPosition += lineHeight;
  });
  
  yPosition += 3;
  
  // ---- TOTALS SECTION ----
  // Separator line
  doc.setDrawColor(200, 200, 200);
  doc.line(margin, yPosition, pageWidth - margin, yPosition);
  
  yPosition += 8;
  
  // Subtotal
  doc.setFont('Helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(100, 100, 100);
  doc.text('Subtotal:', pageWidth - 70, yPosition, { align: 'right' });
  doc.text(`₹${subtotal.toLocaleString('en-IN')}`, pageWidth - margin - 5, yPosition, { align: 'right' });
  
  yPosition += 7;
  
  // Discount
  if (discountAmount > 0) {
    doc.setTextColor(220, 53, 69);
    doc.text('Discount:', pageWidth - 70, yPosition, { align: 'right' });
    doc.text(`-₹${discountAmount.toLocaleString('en-IN')}`, pageWidth - margin - 5, yPosition, { align: 'right' });
    yPosition += 7;
  }
  
  // Total
  doc.setFont('Helvetica', 'bold');
  doc.setFontSize(12);
  doc.setTextColor(31, 41, 55);
  
  doc.setFillColor(212, 255, 36); // lime background
  doc.rect(pageWidth - 75, yPosition - 3, 60, 10, 'F');
  
  doc.setTextColor(31, 41, 55);
  doc.text('TOTAL:', pageWidth - 70, yPosition + 4, { align: 'right' });
  doc.text(`₹${payment.amount.toLocaleString('en-IN')}`, pageWidth - margin - 5, yPosition + 4, { align: 'right' });
  
  yPosition += 15;
  
  // ---- PAYMENT INFO ----
  doc.setFont('Helvetica', 'bold');
  doc.setFontSize(10);
  doc.setTextColor(31, 41, 55);
  doc.text('PAYMENT INFORMATION', margin, yPosition);
  
  yPosition += 8;
  
  doc.setFont('Helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(80, 80, 80);
  
  doc.text(`Payment Method: ${payment.payment_method || 'Online'}`, margin, yPosition);
  doc.text(`Transaction ID: ${payment.transaction_id || payment.ref}`, margin, yPosition + 7);
  doc.text(`Payment Date: ${new Date(payment.created_at).toLocaleDateString('en-IN')}`, margin, yPosition + 14);
  
  yPosition += 25;
  
  // ---- FOOTER ----
  doc.setFontSize(8);
  doc.setTextColor(150, 150, 150);
  
  const footerText = `Flowternity Academy • Professional Sports Training • Generated: ${new Date().toLocaleDateString('en-IN')} ${new Date().toLocaleTimeString('en-IN')}`;
  doc.text(
    footerText,
    margin,
    pageHeight - 10
  );
  
  // Page number
  const pageCount = doc.internal.pages.length - 1;
  if (pageCount > 0) {
    doc.setFontSize(7);
    doc.text(`Page 1 of ${pageCount}`, pageWidth - margin - 15, pageHeight - 10, { align: 'right' });
  }
  
  return doc;
}
