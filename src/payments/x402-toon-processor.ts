/**
 * AR.IO Gateway
 * Copyright (C) 2022-2025 Permanent Data Solutions, Inc. All Rights Reserved.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { Request, Response } from 'express';
import { useFacilitator } from 'x402/verify';
import {
  ERC20TokenAmount,
  PaymentPayload,
  PaymentRequirements,
  settleResponseHeader,
} from 'x402/types';
import { decodePayment } from 'x402/schemes';
import {
  processPriceToAtomicAmount,
  toJsonSafe,
  getPaywallHtml,
} from 'x402/shared';
import log from '../log.js';
import {
  PaymentProcessor,
  PaymentVerificationResult,
  PaymentSettlementResult,
  PaymentRequirementsContext,
} from './types.js';
import { calculateX402Price } from './x402-pricing.js';

export interface X402ToonProcessorConfig {
  walletAddress: `0x${string}`;
  network: 'base' | 'base-sepolia';
  perBytePrice: number;
  minPrice: number;
  maxPrice: number;
  /** TOON connector URL — must expose POST /verify and POST /settle (x402 facilitator API) */
  toonConnectorUrl: `${string}://${string}`;
  version: number;
  appName?: string;
  appLogo?: string;
}

/**
 * x402 payment processor that routes settlement through the TOON ILP connector.
 *
 * Verification uses the standard x402 facilitator API. Settlement returns a BTP
 * balance proof immediately — on-chain settlement happens asynchronously via the
 * ILP mesh, eliminating the blocking wait described in Issue #504.
 */
export class X402ToonProcessor implements PaymentProcessor {
  private config: X402ToonProcessorConfig;
  private facilitator: ReturnType<typeof useFacilitator>;
  private log: ReturnType<typeof log.child>;

  constructor(config: X402ToonProcessorConfig) {
    this.log = log.child({ class: 'X402ToonProcessor' });
    this.config = config;
    // TOON connector implements the standard x402 facilitator API.
    // Its /settle endpoint returns a BTP balance proof without waiting
    // for on-chain confirmation.
    this.facilitator = useFacilitator({ url: config.toonConnectorUrl });
  }

  private calculatePrice(contentLength: number): string {
    const price = calculateX402Price(contentLength, this.config);
    return `$${price.toFixed(3)}`;
  }

  public paymentToTokens(paymentAmountAtomic: string): number {
    const paymentAmountUsd = parseInt(paymentAmountAtomic, 10) / 1_000_000;
    const equivalentContentLength =
      paymentAmountUsd / this.config.perBytePrice;
    return Math.ceil(equivalentContentLength / 1024);
  }

  public paymentToContentSize(paymentAmountAtomic: string): number {
    const paymentAmountUsd = parseInt(paymentAmountAtomic, 10) / 1_000_000;
    return Math.floor(paymentAmountUsd / this.config.perBytePrice);
  }

  public isBrowserRequest(req: Request): boolean {
    const acceptHeader = req.header('Accept');
    const userAgent = req.header('User-Agent');
    if (acceptHeader === undefined || userAgent === undefined) return false;
    return (
      acceptHeader.includes('text/html') && userAgent.includes('Mozilla')
    );
  }

  public calculateRequirements(
    context: PaymentRequirementsContext,
  ): PaymentRequirements {
    const price = this.calculatePrice(context.contentSize);
    const atomicAssetPrice = processPriceToAtomicAmount(
      price,
      this.config.network,
    );

    if ('error' in atomicAssetPrice) {
      throw new Error(`Invalid price format: ${price}`);
    }

    return {
      scheme: 'exact' as const,
      description: `AR.IO Gateway data egress for ${context.contentSize} bytes`,
      network: this.config.network,
      maxAmountRequired: atomicAssetPrice.maxAmountRequired,
      payTo: this.config.walletAddress,
      asset: atomicAssetPrice.asset.address,
      resource: `${context.protocol}://${context.host}${context.originalUrl}`,
      mimeType: context.contentType,
      maxTimeoutSeconds: 300,
      extra: (atomicAssetPrice.asset as ERC20TokenAmount['asset']).eip712,
    };
  }

  public extractPayment(req: Request): PaymentPayload | undefined {
    const paymentHeader = req.headers['x-payment'] as string | undefined;
    if (paymentHeader === undefined) return undefined;
    try {
      const paymentPayload = decodePayment(paymentHeader);
      paymentPayload.x402Version = this.config.version;
      return paymentPayload;
    } catch (error: any) {
      this.log.error('Failed to decode payment header', {
        error: error.message,
      });
      return undefined;
    }
  }

  public async verifyPayment(
    paymentPayload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<PaymentVerificationResult> {
    if (paymentPayload.scheme !== requirements.scheme) {
      return { isValid: false, invalidReason: 'Payment scheme mismatch' };
    }
    if (paymentPayload.network !== requirements.network) {
      return { isValid: false, invalidReason: 'Payment network mismatch' };
    }
    try {
      const verifyResponse = await this.facilitator.verify(
        paymentPayload,
        requirements,
      );
      if (!verifyResponse.isValid) {
        return {
          isValid: false,
          invalidReason: verifyResponse.invalidReason || 'Invalid payment',
          payer: verifyResponse.payer,
        };
      }
      return { isValid: true, payer: verifyResponse.payer };
    } catch (error: any) {
      this.log.error('Payment verification error', { error: error.message });
      return { isValid: false, invalidReason: 'Payment verification failed' };
    }
  }

  /**
   * Routes settlement through the TOON ILP connector. Returns immediately with
   * a BTP balance proof — no timeout needed, on-chain settlement is async.
   */
  public async settlePayment(
    paymentPayload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<PaymentSettlementResult> {
    try {
      const settlementResult = await this.facilitator.settle(
        paymentPayload,
        requirements,
      );
      const responseHeader = settleResponseHeader(settlementResult);
      if (!settlementResult.success) {
        return {
          success: false,
          errorReason: settlementResult.errorReason,
          responseHeader,
        };
      }
      return { success: true, responseHeader };
    } catch (error: any) {
      this.log.error('Payment settlement error', { error: error.message });
      return {
        success: false,
        errorReason: error.message ?? 'settlement_error',
      };
    }
  }

  public sendPaymentRequiredResponse(
    req: Request,
    res: Response,
    requirements: PaymentRequirements,
    options?: {
      error?: string;
      message?: string;
      payer?: string;
      price?: string;
      browserPaymentFlow?: 'redirect' | 'direct';
    },
  ): void {
    if (this.isBrowserRequest(req)) {
      let displayAmount: number;
      if (options?.price !== undefined && options.price.length > 0) {
        const parsed = parseFloat(
          options.price.replace(/[$,]/g, '').trim(),
        );
        displayAmount = Number.isFinite(parsed) ? parsed : NaN;
      } else {
        displayAmount = NaN;
      }
      if (!Number.isFinite(displayAmount)) {
        const atomicAmount = parseInt(requirements.maxAmountRequired, 10);
        if (Number.isNaN(atomicAmount)) {
          throw new Error('Invalid payment requirements');
        }
        displayAmount = atomicAmount / 1_000_000;
      }
      const urlToEncode =
        typeof req.originalUrl === 'string' ? req.originalUrl : req.url || '';
      const browserPaymentFlow = options?.browserPaymentFlow ?? 'redirect';
      const currentUrl =
        browserPaymentFlow === 'direct'
          ? urlToEncode
          : `/ar-io/x402/browser-paywall-redirect/${Buffer.from(urlToEncode).toString('base64url')}`;
      const html = getPaywallHtml({
        amount: displayAmount,
        paymentRequirements: toJsonSafe([requirements]) as any,
        currentUrl,
        testnet: this.config.network === 'base-sepolia',
        appName: this.config.appName,
        appLogo: this.config.appLogo,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.status(402).send(html);
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(402).json({
      x402Version: this.config.version,
      accepts: [requirements],
      error: options?.error,
      message: options?.message,
      payer: options?.payer,
    });
  }
}
