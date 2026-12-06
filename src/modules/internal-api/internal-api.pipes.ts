import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';

@Injectable()
export class ClaveAccesoPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (!/^\d{49}$/.test(value)) {
      throw new BadRequestException(
        'La clave de acceso debe tener exactamente 49 dígitos',
      );
    }
    return value;
  }
}

@Injectable()
export class RucPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (!/^\d{13}$/.test(value)) {
      throw new BadRequestException('El RUC debe tener 13 dígitos');
    }
    return value;
  }
}
